import { useState } from "react";

import { Result } from "better-result";
import { useRouter, useSegments } from "expo-router";
import { Alert, View } from "react-native";
import { useTranslations } from "use-intl";

import {
  canLeaveThread,
  type ChatThreadSeat,
} from "@stll/api-contract/chat-thread-seat";
import { CHAT_THREAD_SHARING } from "@stll/api-contract/chat-thread-shares";
import type { ChatThreadAccess } from "@stll/api-contract/chat-thread-shares";
import { Button } from "@stll/ui/button";
import { Text } from "@stll/ui/text";

import { useChanged } from "@/components/changes";
import { ChatThreadSharedBy } from "@/components/chat-thread-person";
import { useSelection } from "@/components/selection";
import { useSharedChatRefusalText } from "@/components/shared-chat-refusal";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import {
  changeChatThreadShares,
  sharedChatRefusalOf,
} from "@/state/chat-thread-shares";

type ThreadScope = {
  readonly matterId: string | undefined;
  readonly source: AccessTokenSource;
  readonly threadId: string;
};

/**
 * Above a thread's messages, how it is shared: for its owner, Share (or
 * Shared, once anyone else reads it), which opens who can read it; for a
 * colleague, who shared it and, when it was shared with them by name, Leave.
 */
export const ChatThreadShareBar = ({
  access,
  seat,
  stored,
  ...scope
}: ThreadScope & {
  access: ChatThreadAccess;
  seat: ChatThreadSeat;
  /** Whether the server holds the chat yet; an unsent one has nothing to share. */
  stored: boolean;
}) => {
  const t = useTranslations("chat.share");
  const tLink = useTranslations("link");
  const router = useRouter();
  if (seat.type === "owner") {
    if (!stored) {
      return null;
    }
    const shared =
      access.type === "owner" && access.sharing === CHAT_THREAD_SHARING.shared;
    return (
      <View className="flex-row justify-end px-3 pt-2">
        <Button
          onPress={() => {
            router.push({
              pathname: "/chat-share/[threadId]",
              params: {
                threadId: scope.threadId,
                ...(scope.matterId === undefined
                  ? {}
                  : { matterId: scope.matterId }),
              },
            });
          }}
          size="sm"
          variant="outline"
        >
          {shared ? t("shared") : tLink("share")}
        </Button>
      </View>
    );
  }
  return (
    <View className="flex-row items-center gap-3 px-3 pt-2">
      <View className="flex-1">
        <ChatThreadSharedBy owner={seat.access.owner} />
      </View>
      {canLeaveThread(seat.access) ? <LeaveButton {...scope} /> : null}
    </View>
  );
};

/** Leave, asked first: the chat leaves the reader's list until shared again. */
const LeaveButton = ({ matterId, source, threadId }: ThreadScope) => {
  const t = useTranslations("chat.share");
  const tQueue = useTranslations("chat.queue");
  const refusalText = useSharedChatRefusalText();
  const changed = useChanged();
  const router = useRouter();
  const segments: readonly string[] = useSegments();
  const selection = useSelection();
  const { end } = useSession();
  const [leaving, setLeaving] = useState(false);

  const leave = async () => {
    setLeaving(true);
    const left = await changeChatThreadShares({
      change: { type: "leave" },
      fetch,
      matterId,
      source,
      threadId,
    });
    setLeaving(false);
    if (Result.isError(left)) {
      if (left.error._tag === "SignedOutError") {
        end(source);
        return;
      }
      const refusal = sharedChatRefusalOf(left.error);
      Alert.alert(refusal === null ? t("leaveFailed") : refusalText(refusal));
      return;
    }
    changed("chats");
    // The chat is gone for them: off its own screen, or out of the column
    // beside the chats.
    if (segments[0] === "thread") {
      if (router.canGoBack()) {
        router.back();
      } else {
        router.replace("/");
      }
    } else {
      selection.select("thread", null);
    }
  };

  return (
    <Button
      loading={leaving}
      onPress={() => {
        Alert.alert(t("leaveTitle"), t("leaveDescription"), [
          { style: "cancel", text: tQueue("cancel") },
          {
            onPress: () => {
              void leave();
            },
            style: "destructive",
            text: t("leave"),
          },
        ]);
      }}
      size="sm"
      variant="outline"
    >
      {t("leave")}
    </Button>
  );
};

/**
 * Above the composer of a chat others read: answers here use no one's
 * personal context, with what that leaves out a tap away.
 */
export const SharedChatContextNotice = () => {
  const t = useTranslations("chat.share");
  const [open, setOpen] = useState(false);
  return (
    <View className="gap-1 px-3 pb-1" testID="shared-chat-context-notice">
      <View className="flex-row items-center gap-2">
        <View className="flex-1">
          <Text variant="caption">{t("personalContextOffShort")}</Text>
        </View>
        <Button
          accessibilityLabel={t("personalContextDetails")}
          accessibilityState={{ expanded: open }}
          onPress={() => {
            setOpen((shown) => !shown);
          }}
          size="inline"
        >
          {t("personalContextDetails")}
        </Button>
      </View>
      {open ? <Text variant="caption">{t("personalContextOff")}</Text> : null}
    </View>
  );
};

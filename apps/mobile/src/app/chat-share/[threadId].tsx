import { useLocalSearchParams } from "expo-router";
import { ScrollView } from "react-native";
import { useTranslations } from "use-intl";

import { ChatThreadShareSheet } from "@/components/chat-thread-share-sheet";
import { screenStyles } from "@/components/empty-state-screen";
import { LinkedScreenHeader } from "@/components/linked-screen-header";
import { useSession } from "@/connection/session-provider";

/**
 * Who can read one of the person's chats, as a sheet over the chat: opened
 * from the chat's Share, with its matter, which the server asks for.
 */
const ChatShareScreen = () => {
  const t = useTranslations("chat.share");
  const { state } = useSession();
  const { matterId, threadId } = useLocalSearchParams<{
    matterId?: string;
    threadId: string;
  }>();

  return (
    <>
      <LinkedScreenHeader
        fallback="/"
        presentation="modal"
        title={t("title")}
      />
      <ScrollView
        alwaysBounceVertical={false}
        className="bg-background flex-1"
        contentContainerStyle={screenStyles.content}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
      >
        {state.status === "signed-in" ? (
          <ChatThreadShareSheet
            matterId={matterId}
            source={state.source}
            threadId={threadId}
          />
        ) : null}
      </ScrollView>
    </>
  );
};

export default ChatShareScreen;

import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { ScrollView } from "react-native";
import { useTranslations } from "use-intl";

import { ChatThreadShareSheet } from "@/components/chat-thread-share-sheet";
import { screenStyles } from "@/components/empty-state-screen";
import { useSession } from "@/connection/session-provider";

/**
 * Who can read one of the person's chats, as a sheet over the chat: opened
 * from the chat's Share, with its matter, which the server asks for.
 */
const ChatShareScreen = () => {
  const t = useTranslations("chat.share");
  const tabs = useTranslations("tabs");
  const router = useRouter();
  const { state } = useSession();
  const { matterId, threadId } = useLocalSearchParams<{
    matterId?: string;
    threadId: string;
  }>();

  return (
    <>
      <Stack.Screen
        options={{
          title: t("title"),
          unstable_headerLeftItems: () => [
            {
              label: tabs("close"),
              onPress: () => {
                router.back();
              },
              type: "button",
            },
          ],
        }}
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

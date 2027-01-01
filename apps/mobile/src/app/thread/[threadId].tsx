import { Stack, useLocalSearchParams } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import { useTranslations } from "use-intl";

import { ChatThreadView } from "@/components/chat-thread-view";
import { ChatTitle } from "@/components/chat-title";
import { screenStyles } from "@/components/empty-state-screen";
import { KeyboardAvoidingPane } from "@/components/keyboard-avoiding-pane";
import { useSession } from "@/connection/session-provider";
import { useAppColors } from "@/theme";

/**
 * One chat thread, opened from the Chat tab, which passes its title along so
 * the header shows it before the messages load, and its matter, which the
 * server asks for. A new conversation arrives `fresh`, under an id the phone
 * chose. The message box rides above the keyboard.
 */
const ThreadScreen = () => {
  const colors = useAppColors();
  const t = useTranslations("tabs");
  const { state } = useSession();
  const {
    commentId,
    dictated,
    fresh,
    keptId,
    matterId,
    shareId,
    threadId,
    title,
  } = useLocalSearchParams<{
    /** The comment a notification opened the chat at. */
    commentId?: string;
    /** Dictated text the new conversation's message starts with. */
    dictated?: string;
    fresh?: string;
    /** The kept dictation `dictated` is. */
    keptId?: string;
    matterId?: string;
    /** A share from another app the new conversation starts with. */
    shareId?: string;
    threadId: string;
    title?: string;
  }>();

  return (
    <SafeAreaView
      edges={["bottom"]}
      style={[screenStyles.screen, { backgroundColor: colors.background }]}
    >
      <Stack.Screen
        options={{
          headerBackButtonDisplayMode: "minimal",
          headerShadowVisible: false,
          headerStyle: { backgroundColor: colors.background },
          headerTintColor: colors.text,
          headerTitleStyle: { color: colors.text },
        }}
      />
      <ChatTitle
        fallback={title ?? t("chat")}
        fresh={fresh === "1"}
        threadId={threadId}
      >
        {(shown) => <Stack.Screen options={{ title: shown }} />}
      </ChatTitle>
      <KeyboardAvoidingPane>
        {state.status === "signed-in" ? (
          <ChatThreadView
            dictated={dictated}
            fresh={fresh === "1"}
            keptId={keptId}
            matterId={matterId}
            shareId={shareId}
            shareInHeader
            soughtCommentId={commentId}
            source={state.source}
            threadId={threadId}
          />
        ) : null}
      </KeyboardAvoidingPane>
    </SafeAreaView>
  );
};

export default ThreadScreen;

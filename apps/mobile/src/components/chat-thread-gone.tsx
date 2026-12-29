import { useSyncExternalStore } from "react";

import { Platform, ScrollView, Share, View } from "react-native";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Text } from "@stll/ui/text";

import { EmptyCard } from "@/components/empty-state-screen";
import { useThreadDrafts } from "@/components/thread-drafts";
import { ApiRequestError } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";

/**
 * Whether a read of a stored chat found it gone. The server answers the same
 * for a deleted chat and for one the member lost access to, and so does the
 * phone.
 */
export const isChatGone = (error: ApiError): boolean =>
  ApiRequestError.is(error) && error.status === 404;

/**
 * Where a chat stood that the member can no longer open. What they had not
 * sent stays: the text to select or hand to the share sheet, which copies it
 * too, and the files attached to it.
 */
export const ChatThreadGone = () => {
  const t = useTranslations("chat");
  const tLink = useTranslations("link");
  const { drafts } = useThreadDrafts();
  const { active, pending } = useSyncExternalStore(
    drafts.subscribe,
    drafts.read,
  );
  const unsent = [active, ...pending];
  const text = unsent
    .map((draft) => draft.text)
    .filter((typed) => typed.trim() !== "")
    .join("\n\n");
  const attachments = unsent.flatMap((draft) => draft.attachments);
  return (
    <ScrollView contentContainerClassName="gap-4 p-4" testID="chat-thread-gone">
      <EmptyCard title={t("noLongerAvailable")} />
      {text === "" ? null : (
        <View className="border-border gap-3 rounded-xl border p-4">
          <Text selectable>{text}</Text>
          <Button
            className="self-start"
            onPress={() => {
              void Share.share({ message: text });
            }}
            size="inline"
            variant="muted"
          >
            <Text variant="caption">{tLink("share")}</Text>
          </Button>
        </View>
      )}
      {attachments.map(({ id, name, uri }) => (
        <View className="flex-row items-center gap-3" key={id}>
          <Text className="shrink" variant="caption">
            {name}
          </Text>
          {/* Android's share sheet takes no file from React Native. */}
          {Platform.OS === "ios" ? (
            <Button
              onPress={() => {
                void Share.share({ url: uri });
              }}
              size="inline"
              variant="muted"
            >
              <Text variant="caption">{tLink("share")}</Text>
            </Button>
          ) : null}
        </View>
      ))}
    </ScrollView>
  );
};

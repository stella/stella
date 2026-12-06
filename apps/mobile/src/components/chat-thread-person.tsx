import { View } from "react-native";
import { useLocale, useTranslations } from "use-intl";

import { threadPersonName } from "@stll/api-contract/chat-thread-seat";
import type { ChatThreadPerson } from "@stll/api-contract/chat-thread-shares";
import { ContactMark } from "@stll/ui/contact-mark";
import { Text } from "@stll/ui/text";

/**
 * A person a shared chat names, as a mark: their initials, or a plain
 * person glyph once they left the organization. Decorative: their name is
 * always said beside it.
 */
export const ChatThreadPersonMark = ({
  person,
  size = 16,
}: {
  person: ChatThreadPerson;
  size?: number;
}) => {
  const locale = useLocale();
  return (
    <ContactMark
      locale={locale}
      name={threadPersonName(person)}
      size={size}
      type="person"
    />
  );
};

/** "Shared by …" for a chat someone else shared with the reader. */
export const ChatThreadSharedBy = ({ owner }: { owner: ChatThreadPerson }) => {
  const t = useTranslations("chat.share");
  const name = threadPersonName(owner);
  return (
    <View className="flex-row items-center gap-1.5">
      <ChatThreadPersonMark person={owner} size={12} />
      <View className="flex-1">
        <Text numberOfLines={1} variant="caption">
          {name === null ? t("sharedByFormerMember") : t("sharedBy", { name })}
        </Text>
      </View>
    </View>
  );
};

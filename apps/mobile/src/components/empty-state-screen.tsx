import { StyleSheet, View } from "react-native";

import { Text } from "@stll/ui/text";

import {
  READABLE_MAX_WIDTH,
  screenContentStyle,
} from "@/components/screen-content";

/** What a list shows when it has nothing, centred in a quiet card: one line,
 *  and either what will appear here or, as a child, the action that fills it. */
export const EmptyCard = ({
  children,
  description,
  title,
}: React.PropsWithChildren<{ description?: string; title: string }>) => (
  <View className="border-border bg-card min-h-64 flex-1 items-center justify-center gap-2 rounded-xl border p-8">
    <Text variant="headline">{title}</Text>
    {description === undefined ? null : (
      <Text className="max-w-90 text-center" variant="caption">
        {description}
      </Text>
    )}
    {children}
  </View>
);

export const screenStyles = StyleSheet.create({
  content: screenContentStyle,
  /** A block, such as the message box, kept to the content's width. */
  readable: {
    alignSelf: "center",
    maxWidth: READABLE_MAX_WIDTH,
    width: "100%",
  },
  screen: {
    flex: 1,
  },
});

import type { ReactNode } from "react";

import { StyleSheet, View } from "react-native";

import { Text } from "@stll/ui/text";

import {
  READABLE_MAX_WIDTH,
  screenContentStyle,
} from "@/components/screen-content";

/** What a page shows when it has nothing, centred in a quiet card: one line,
 *  and either what will appear here or the action that fills it. Children say
 *  more, such as why the list could not load. */
export const EmptyCard = ({
  action,
  children,
  description,
  title,
}: React.PropsWithChildren<{
  action?: ReactNode;
  description?: string;
  title: string;
}>) => (
  <View className="border-border bg-card min-h-64 flex-1 items-center justify-center gap-2 rounded-xl border p-8">
    <Text accessibilityRole="header" variant="headline">
      {title}
    </Text>
    {description === undefined ? null : (
      <Text className="max-w-90 text-center" variant="caption">
        {description}
      </Text>
    )}
    {children}
    {action === undefined ? null : (
      // As far from the words as on a page before its first entry.
      <View className="pt-4">{action}</View>
    )}
  </View>
);

/** What one section among others shows when it has nothing: a row's height,
 *  so the sections after it stay in view. */
export const EmptySection = ({ title }: { title: string }) => (
  <View className="border-border bg-card min-h-12 justify-center rounded-xl border px-4 py-3">
    <Text variant="caption">{title}</Text>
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

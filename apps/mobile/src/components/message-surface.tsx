import type { PropsWithChildren } from "react";

import { GlassView } from "expo-glass-effect";
import { Platform, View } from "react-native";
import type { StyleProp, ViewStyle } from "react-native";

/**
 * What a short message over the screen is written on: glass where the system
 * has it, a card elsewhere. The glass is nearly filled, since what lies under
 * a message is mostly text, and text read through text is neither.
 */
export const MessageSurface = ({
  children,
  interactive = false,
  style,
}: PropsWithChildren<{
  interactive?: boolean;
  style: StyleProp<ViewStyle>;
}>) =>
  Platform.OS === "ios" ? (
    <GlassView
      glassEffectStyle="regular"
      isInteractive={interactive}
      style={style}
    >
      <View className="bg-card/90 absolute inset-0" />
      {children}
    </GlassView>
  ) : (
    <View className="border-border bg-card border shadow-md" style={style}>
      {children}
    </View>
  );

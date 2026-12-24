import { ScrollView, View } from "react-native";

import { keyedClausesOf } from "../lib/clauses";
import { Button } from "./button.native";
import type { SetupCoverContract } from "./setup-cover.shared";
import { Text } from "./text.native";

type SetupCoverProps = SetupCoverContract & {
  /** What the phone keeps for itself at the top and the foot. */
  insets: { bottom: number; top: number };
};

/** The widest the text and its actions grow, on a tablet. */
const MAX_TEXT_WIDTH = 520;

/**
 * The web's cover (./setup-cover.tsx) on a phone: the product at work, then
 * what it is for and the one action that starts it. The picture takes the
 * height the text leaves and is hidden from a screen reader, which hears the
 * same from the text under it; text set very large scrolls.
 */
export const SetupCover = ({
  backdrop,
  children,
  header,
  insets,
  notice,
  picture,
  primary,
  reason,
  title,
}: SetupCoverProps) => (
  <View className="flex-1">
    {backdrop}
    <ScrollView
      alwaysBounceVertical={false}
      className="flex-1"
      contentContainerStyle={{ flexGrow: 1 }}
      keyboardShouldPersistTaps="handled"
    >
      <View className="px-6" style={{ paddingTop: insets.top + 12 }}>
        {header}
      </View>
      <View
        accessibilityElementsHidden
        className="min-h-44 flex-1 overflow-hidden"
        importantForAccessibility="no-hide-descendants"
        pointerEvents="none"
      >
        {picture}
      </View>
      <View
        className="w-full gap-4 self-center px-6 pt-4"
        style={{ maxWidth: MAX_TEXT_WIDTH, paddingBottom: insets.bottom + 16 }}
      >
        <View className="gap-2">
          <Title>{title}</Title>
          {notice ?? <Text variant="caption">{reason}</Text>}
        </View>
        <Button
          {...(primary.waitingFor === undefined
            ? {}
            : { accessibilityHint: primary.waitingFor })}
          disabled={primary.waitingFor !== undefined}
          icon={primary.icon}
          loading={primary.busy === true}
          onPress={primary.onAct}
          size="lg"
        >
          {primary.label}
        </Button>
        {children}
      </View>
    </ScrollView>
  </View>
);

/** The title breaks where its sentence does, as on the web
 *  (./setup-frame.tsx): a clause moves to the next line whole, and only one
 *  wider than the screen wraps, inside itself. Read out as one heading. */
const Title = ({ children }: { children: string }) => (
  <View
    accessibilityLabel={children}
    accessibilityRole="header"
    accessible
    className="flex-row flex-wrap gap-x-2"
  >
    {keyedClausesOf(children).map(({ clause, key }) => (
      <Text className="max-w-full" key={key} variant="display">
        {clause}
      </Text>
    ))}
  </View>
);

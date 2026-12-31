import type { PropsWithChildren, ReactNode } from "react";

import { View } from "react-native";

import { SETTINGS_TEXT, Text } from "@stll/ui/text";

import { PickerCard } from "@/components/picker-row";
import {
  LIST_PADDING_TOP,
  screenContentStyle,
} from "@/components/screen-content";

export const settingsContent = {
  ...screenContentStyle,
  paddingHorizontal: 16,
  paddingTop: LIST_PADDING_TOP,
};

export const SettingsCard = ({
  title,
  children,
}: PropsWithChildren<{ title?: string }>) => {
  const card = <PickerCard variant="settings">{children}</PickerCard>;
  return title ? (
    <View className="gap-2">
      <Text
        accessibilityRole="header"
        className="text-muted-foreground px-4"
        variant="section"
        style={SETTINGS_TEXT.section}
      >
        {title}
      </Text>
      {card}
    </View>
  ) : (
    card
  );
};

export const SettingsTitle = ({
  children,
  danger,
  selectable,
}: PropsWithChildren<{ danger?: boolean; selectable?: boolean }>) => (
  <Text
    selectable={selectable ?? false}
    className={danger ? "text-destructive-foreground" : ""}
    style={SETTINGS_TEXT.title}
  >
    {children}
  </Text>
);

export const SettingsNote = ({ children }: PropsWithChildren) => (
  <Text variant="caption" {...SETTINGS_TEXT.note}>
    {children}
  </Text>
);

export const SettingsLabel = ({
  title,
  hint,
}: {
  title: ReactNode;
  hint?: string | null | undefined;
}) => (
  <View className="flex-1 gap-0.5">
    {typeof title === "string" ? <SettingsTitle>{title}</SettingsTitle> : title}
    {hint ? <SettingsNote>{hint}</SettingsNote> : null}
  </View>
);

import { useState } from "react";

import { View } from "react-native";

import { Button } from "./button.native";
import type { DottedDetailContract } from "./dotted-detail.shared";
import { SETTINGS_TEXT, Text } from "./text.native";

/** The explanation expands in place, keeping the label and focus in reach. */
export const DottedDetail = ({
  children,
  detail,
  title,
  size,
  hint,
  trailing,
}: DottedDetailContract & {
  size?: "default" | "settings";
  /** Keep the hint beside a switch so opening help never shifts the control. */
  hint?: string | undefined;
  trailing?: React.ReactNode;
}) => {
  const [expanded, setExpanded] = useState(false);
  const settings = size === "settings";
  const settingsSwitch = settings && Boolean(trailing);
  const header = hint
    ? "flex-row items-center gap-3"
    : "min-h-[46px] flex-row items-center gap-3";
  return (
    <View className={settingsSwitch ? "flex-1" : "shrink"}>
      <View
        className={
          settingsSwitch
            ? header
            : "flex-row flex-wrap items-center justify-between gap-x-2"
        }
      >
        <Button
          accessibilityState={{ expanded }}
          className={
            settings
              ? "min-h-11 max-w-full min-w-11 flex-1 justify-center gap-0.5 border-0 py-0.5"
              : "min-h-11 max-w-full min-w-11 justify-center"
          }
          onPress={() => setExpanded((open) => !open)}
          variant="plain"
        >
          <Text
            variant={settings ? "body" : "rowTitle"}
            style={{
              ...(settings ? SETTINGS_TEXT.title : {}),
              textDecorationLine: "underline",
              textDecorationStyle: "dotted",
            }}
          >
            {children}
          </Text>
          {(settingsSwitch || !expanded) && hint ? (
            <Text variant="caption" {...SETTINGS_TEXT.note}>
              {hint}
            </Text>
          ) : null}
        </Button>
        {trailing}
      </View>
      {expanded ? (
        <View
          className={
            settingsSwitch && hint ? "gap-1 pt-0.5 pb-2" : "gap-1 pb-2"
          }
          accessibilityLiveRegion="polite"
        >
          {title === children ? null : <Text variant="rowTitle">{title}</Text>}
          <Text
            selectable
            variant="caption"
            {...(settings ? SETTINGS_TEXT.note : {})}
          >
            {detail}
          </Text>
        </View>
      ) : null}
    </View>
  );
};

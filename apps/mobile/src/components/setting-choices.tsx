import type { ReactNode } from "react";
import { useState } from "react";

import { View } from "react-native";

import { SETTINGS_TEXT, Text } from "@stll/ui/text";

import { ChoiceIcon, DisclosureIcon } from "@/components/direction-icons";
import { PickerRow } from "@/components/picker-row";
import { SettingsLabel, SettingsTitle } from "@/components/settings-card";
import { CheckIcon } from "@/icons.gen";
import { useUiColors } from "@/theme";

type Row = {
  title: string;
  hint?: string | undefined;
  hideHintWhenOpen?: boolean;
  value?: string | undefined;
  last?: boolean | undefined;
  disabled?: boolean | undefined;
};

export const SettingFold = ({
  title,
  hint,
  hideHintWhenOpen = false,
  value,
  last = false,
  disabled,
  children,
}: Row & { children: (close: () => void) => ReactNode }) => {
  const [open, setOpen] = useState(false);
  const ui = useUiColors();

  return (
    <>
      <PickerRow
        last={last && !open}
        disabled={disabled ?? false}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
      >
        <View
          className={
            hint
              ? "flex-1 flex-row items-center py-0.5"
              : "flex-1 flex-row items-center"
          }
        >
          <SettingsLabel
            title={title}
            hint={hideHintWhenOpen && open ? undefined : hint}
          />
        </View>
        {value === undefined ? (
          <DisclosureIcon color={ui.mutedForeground} open={open} size={17} />
        ) : (
          <View className="max-w-[50%] flex-row items-center gap-2">
            <Text
              style={SETTINGS_TEXT.title}
              className="shrink"
              variant="caption"
            >
              {value}
            </Text>
            <ChoiceIcon color={ui.mutedForeground} size={17} />
          </View>
        )}
      </PickerRow>
      {open ? (
        <View className="gap-2 px-3 py-2">
          {children(() => setOpen(false))}
        </View>
      ) : null}
    </>
  );
};

type Option<T> = { id: T; title: string; notes?: readonly string[] };
export const SettingChoices = <T extends string | number | null>({
  rows,
  selected,
  onPick,
  detail,
  ...row
}: Row & {
  rows: readonly Option<T>[];
  selected: T;
  onPick: (choice: T) => void;
  detail?: string;
}) => {
  const ui = useUiColors();
  const current = rows.find((item) => item.id === selected);
  return (
    <SettingFold {...row} value={row.value ?? current?.title}>
      {(close) => (
        <>
          {detail ? <Text variant="caption">{detail}</Text> : null}
          <View className="-mx-3" accessibilityRole="radiogroup">
            {rows.map(({ title, id, notes }, index) => (
              <PickerRow
                key={id ?? "auto"}
                last={index === rows.length - 1}
                accessibilityRole="radio"
                accessibilityState={{ selected: id === selected }}
                disabled={row.disabled ?? false}
                onPress={() => {
                  onPick(id);
                  close();
                }}
              >
                <View className="flex-1 gap-0.5">
                  <SettingsTitle>{title}</SettingsTitle>
                  {notes && notes.length > 0 ? (
                    <Text variant="caption">{notes.join(" · ")}</Text>
                  ) : null}
                </View>
                {id === selected ? (
                  <CheckIcon size={18} color={ui.foreground} />
                ) : null}
              </PickerRow>
            ))}
          </View>
        </>
      )}
    </SettingFold>
  );
};

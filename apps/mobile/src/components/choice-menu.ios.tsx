import {
  Button,
  Host,
  HStack,
  Image,
  Menu,
  Section,
  Text,
} from "@expo/ui/swift-ui";
import {
  accessibilityLabel,
  accessibilityValue,
  disabled as disabledWhen,
  font,
  foregroundStyle,
  frame,
} from "@expo/ui/swift-ui/modifiers";

import { SETTINGS_TEXT } from "@stll/ui/text";

import type { ChoiceMenuProps } from "@/components/choice-menu";
import { useUiColors } from "@/theme";

const LABEL_SIZE = 14;

/**
 * The choice beside a list's heading on an iPhone: its words are drawn here,
 * and the menu they open is the system's own, the current choice ticked. Its
 * mark points both ways: one that points down folds a group (`DisclosureIcon`).
 */
export const ChoiceMenu = <Value extends string>({
  action,
  disabled = false,
  onChange,
  options,
  title,
  value,
  valueLabel,
  variant,
}: ChoiceMenuProps<Value>) => {
  const settings = variant === "settings";
  const ui = useUiColors();
  const label =
    valueLabel ??
    options.find((option) => option.value === value)?.label ??
    title;

  return (
    <Host matchContents>
      <Menu
        label={
          <HStack
            spacing={4}
            modifiers={settings ? [frame({ minHeight: 44 })] : []}
          >
            <Text
              modifiers={[
                settings
                  ? font({
                      textStyle: "body",
                      family: "DMSans-Regular",
                      size: SETTINGS_TEXT.title.fontSize,
                    })
                  : font({ family: "DMSans-Medium", size: LABEL_SIZE }),
                foregroundStyle(settings ? ui.mutedForeground : ui.foreground),
              ]}
            >
              {label}
            </Text>
            <Image
              color={ui.mutedForeground}
              size={11}
              systemName="chevron.up.chevron.down"
            />
          </HStack>
        }
        modifiers={[
          accessibilityLabel(title),
          accessibilityValue(label),
          disabledWhen(disabled),
        ]}
      >
        <Section title={title}>
          {options.map((option) => (
            <Button
              key={option.value}
              label={option.label}
              onPress={() => {
                onChange(option.value);
              }}
              {...(option.value === value
                ? { systemImage: "checkmark" as const }
                : {})}
            />
          ))}
        </Section>
        {action === undefined ? null : (
          <Section>
            <Button label={action.label} onPress={action.onPress} />
          </Section>
        )}
      </Menu>
    </Host>
  );
};

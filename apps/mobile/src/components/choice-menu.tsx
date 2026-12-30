import { useState } from "react";

import { useTranslations } from "use-intl";

import { ListGroupAction } from "@stll/ui/list";
import {
  Sheet,
  SheetClose,
  SheetHeader,
  SheetPopup,
  SheetTitle,
} from "@stll/ui/sheet";
import { Text } from "@stll/ui/text";

import { ChoiceIcon } from "@/components/direction-icons";
import { PickerCard, PickerRow } from "@/components/picker-row";
import { CheckIcon } from "@/icons.gen";
import { useUiColors } from "@/theme";

export type ChoiceMenuProps<Value extends string> = {
  /** Something else the menu does, set apart under its choices. */
  action?: { readonly label: string; readonly onPress: () => void };
  onChange: (value: Value) => void;
  options: readonly { readonly label: string; readonly value: Value }[];
  /** What is chosen here, such as "Country"; a screen reader says it first. */
  title: string;
  value: Value;
  /** The words the control shows, where they differ from the choice's own. */
  valueLabel?: string;
};

/**
 * A choice in words beside a list's heading: it says what the list shows now
 * and opens the other choices, the current one ticked. On Android a sheet
 * holds them; an iPhone opens the system's menu (./choice-menu.ios.tsx). Its
 * mark points both ways: one that points down folds a group (`DisclosureIcon`).
 */
export const ChoiceMenu = <Value extends string>({
  action,
  onChange,
  options,
  title,
  value,
  valueLabel,
}: ChoiceMenuProps<Value>) => {
  const ui = useUiColors();
  const tabs = useTranslations("tabs");
  const [open, setOpen] = useState(false);
  const label =
    valueLabel ?? options.find((option) => option.value === value)?.label;

  return (
    <>
      <ListGroupAction
        accessibilityLabel={title}
        accessibilityValue={{ text: label }}
        mark={<ChoiceIcon color={ui.mutedForeground} size={16} />}
        onPress={() => {
          setOpen(true);
        }}
      >
        {label}
      </ListGroupAction>
      <Sheet onOpenChange={setOpen} open={open}>
        <SheetPopup>
          <SheetHeader>
            <SheetTitle>{title}</SheetTitle>
            <SheetClose>{tabs("close")}</SheetClose>
          </SheetHeader>
          <PickerCard>
            {options.map((option, index) => (
              <PickerRow
                accessibilityRole="radio"
                accessibilityState={{ selected: option.value === value }}
                key={option.value}
                last={action === undefined && index === options.length - 1}
                onPress={() => {
                  setOpen(false);
                  onChange(option.value);
                }}
              >
                <Text className="flex-1" variant="rowTitle">
                  {option.label}
                </Text>
                {option.value === value ? (
                  <CheckIcon color={ui.foreground} size={18} />
                ) : null}
              </PickerRow>
            ))}
            {action === undefined ? null : (
              <PickerRow
                last
                onPress={() => {
                  setOpen(false);
                  action.onPress();
                }}
              >
                <Text className="flex-1" variant="rowTitle">
                  {action.label}
                </Text>
              </PickerRow>
            )}
          </PickerCard>
        </SheetPopup>
      </Sheet>
    </>
  );
};

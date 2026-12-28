import { useRef, useState } from "react";

import { I18nManager, Platform, View } from "react-native";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  Sheet,
  SheetClose,
  SheetHeader,
  SheetPopup,
  SheetTitle,
} from "@stll/ui/sheet";
import { Text } from "@stll/ui/text";

import { PickerRow } from "@/components/picker-row";
import { GripVerticalIcon } from "@/icons.gen";
import { useUiColors } from "@/theme";

// Keep the first dots at the text inset. The row reaches into the gutter
// so the full 44-point grip is inside its parent's touchable bounds.
export const REORDER_ROW_INSET =
  Platform.OS === "web" && I18nManager.isRTL
    ? { marginRight: -16 }
    : { marginInlineStart: -16 };

type Props = {
  disabled?: boolean;
  count: number;
  index: number;
  title: string;
  label: string;
  up: string;
  down: string;
  onMove: (from: number, to: number) => void;
  onDragBegin: (from: number) => void;
  onDragMove: (dy: number) => void;
  onDragEnd: (cancelled: boolean) => void;
};

export const ReorderHandle = ({
  disabled = false,
  count,
  index,
  title,
  label,
  up,
  down,
  onMove,
  onDragBegin,
  onDragMove,
  onDragEnd,
}: Props) => {
  const [open, setOpen] = useState(false);
  const start = useRef(0);
  const dragging = useRef(false);
  const ui = useUiColors();
  const tabs = useTranslations("tabs");
  if (count < 2) {
    return null;
  }
  const choices = [
    { to: index - 1, text: up },
    { to: index + 1, text: down },
  ].filter(({ to }) => to >= 0 && to < count);
  return (
    <>
      <View
        className="touch-none"
        onStartShouldSetResponderCapture={() => !disabled}
        onResponderGrant={({ nativeEvent }) => {
          start.current = nativeEvent.pageY;
          dragging.current = false;
          // Hold the scroll view before Android can intercept a quick drag.
          onDragBegin(index);
        }}
        onResponderMove={({ nativeEvent }) => {
          const dy = nativeEvent.pageY - start.current;
          if (!dragging.current) {
            if (Math.abs(dy) <= 5) {
              return;
            }
            dragging.current = true;
          }
          onDragMove(dy);
        }}
        onResponderTerminationRequest={() => false}
        onResponderTerminate={() => onDragEnd(true)}
        onResponderRelease={() => {
          onDragEnd(!dragging.current);
          if (!dragging.current) {
            setOpen(true);
          }
        }}
      >
        <Button
          disabled={disabled}
          style={{ minWidth: 44, minHeight: 44 }}
          size="icon"
          variant="ghost"
          accessibilityLabel={label}
          accessibilityValue={{ min: 1, now: index + 1, max: count }}
          accessibilityActions={choices.map(({ text, to }) => ({
            label: text,
            name: to < index ? "moveUp" : "moveDown",
          }))}
          onAccessibilityAction={({ nativeEvent }) => {
            const option = choices.find(
              ({ to }) =>
                (to < index ? "moveUp" : "moveDown") === nativeEvent.actionName,
            );
            if (option && !disabled) {
              onMove(index, option.to);
            }
          }}
          onPress={() => setOpen(true)}
        >
          <GripVerticalIcon color={ui.mutedForeground} size={22} />
        </Button>
      </View>
      {open ? (
        <Sheet onOpenChange={setOpen} open>
          <SheetPopup>
            <SheetHeader>
              <SheetTitle
                className="min-w-0 flex-1"
                numberOfLines={1}
                style={{
                  textAlign: I18nManager.isRTL ? "right" : "left",
                  writingDirection: "auto",
                }}
              >
                {title}
              </SheetTitle>
              <SheetClose>{tabs("close")}</SheetClose>
            </SheetHeader>
            {choices.map(({ to, text }, slot) => (
              <PickerRow
                key={text}
                last={slot === choices.length - 1}
                onPress={() => {
                  setOpen(false);
                  onMove(index, to);
                }}
              >
                <Text variant="rowTitle">{text}</Text>
              </PickerRow>
            ))}
          </SheetPopup>
        </Sheet>
      ) : null}
    </>
  );
};

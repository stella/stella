import { createContext, use, useRef, useState } from "react";
import type { PropsWithChildren } from "react";

import { GlassView } from "expo-glass-effect";
import { Platform, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useLatestCallback, useMountEffect } from "@stll/ui/effects";
import { Text } from "@stll/ui/text";

import { WindowOverlay } from "@/components/window-overlay";
import { Undo2Icon } from "@/icons.gen";
import { useUiColors } from "@/theme";

type UndoToastItem = {
  readonly id: number;
  readonly label: string;
  readonly onUndo: () => void;
};

type UndoToastContextValue = {
  readonly showUndo: (item: {
    readonly label: string;
    readonly onUndo: () => void;
  }) => void;
};

const UndoToastContext = createContext<UndoToastContextValue | null>(null);

const TOAST_VISIBLE_MS = 4500;
const TAB_BAR_CLEARANCE = 78;

export const UndoToastProvider = ({ children }: PropsWithChildren) => {
  const [toast, setToast] = useState<UndoToastItem | null>(null);
  const nextId = useRef(1);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = () => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  };

  useMountEffect(() => () => {
    clearTimer();
  });

  const showUndo = useLatestCallback(
    ({
      label,
      onUndo,
    }: {
      readonly label: string;
      readonly onUndo: () => void;
    }) => {
      clearTimer();
      const id = nextId.current;
      nextId.current += 1;
      setToast({ id, label, onUndo });
      timer.current = setTimeout(() => {
        timer.current = null;
        setToast((current) => (current?.id === id ? null : current));
      }, TOAST_VISIBLE_MS);
    },
  );

  const dismiss = () => {
    clearTimer();
    setToast(null);
  };

  return (
    <UndoToastContext value={{ showUndo }}>
      {children}
      {toast === null ? null : (
        <UndoToastPill
          key={toast.id}
          label={toast.label}
          onUndo={() => {
            dismiss();
            toast.onUndo();
          }}
        />
      )}
    </UndoToastContext>
  );
};

export const useUndoToast = (): UndoToastContextValue["showUndo"] => {
  const ctx = use(UndoToastContext);
  return ctx?.showUndo ?? (() => undefined);
};

const UndoToastPill = ({
  label,
  onUndo,
}: {
  readonly label: string;
  readonly onUndo: () => void;
}) => {
  const insets = useSafeAreaInsets();
  const ui = useUiColors();
  const undoLabel = useTranslations("keyboard")("undo");
  const bottom = insets.bottom + TAB_BAR_CLEARANCE;

  const content = (
    <View className="flex-row items-center gap-3 px-4 py-2.5">
      <Text className="flex-1" numberOfLines={1} variant="rowTitle">
        {label}
      </Text>
      <Button
        icon={<Undo2Icon color={ui.info} size={15} />}
        onPress={onUndo}
        size="sm"
        variant="ghost"
      >
        {undoLabel}
      </Button>
    </View>
  );

  return (
    <WindowOverlay>
      <View pointerEvents="box-none" style={[styles.host, { bottom }]}>
        {Platform.OS === "ios" ? (
          <GlassView glassEffectStyle="regular" style={styles.pill}>
            {content}
          </GlassView>
        ) : (
          <View
            className="border-border bg-card border shadow-md"
            style={styles.pill}
          >
            {content}
          </View>
        )}
      </View>
    </WindowOverlay>
  );
};

const styles = StyleSheet.create({
  host: {
    alignItems: "center",
    left: 16,
    position: "absolute",
    right: 16,
  },
  pill: {
    borderRadius: 999,
    maxWidth: 420,
    overflow: "hidden",
    width: "100%",
  },
});

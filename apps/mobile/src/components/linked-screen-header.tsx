import { type ReactNode, useCallback } from "react";

import {
  Stack,
  useCanGoBack,
  useFocusEffect,
  useNavigation,
  useRouter,
} from "expo-router";
import type { Href } from "expo-router";
import { BackHandler, Platform } from "react-native";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useLatestCallback } from "@stll/ui/effects";

import { XIcon } from "@/icons.gen";
import { type ExitSource, leaveLinkedScreen } from "@/state/linked-screen";
import { useAppColors } from "@/theme";

/** A system link can present a screen without a previous stack entry. */
export const LinkedScreenHeader = ({
  title,
  hideClose = false,
  right,
  beforeClose,
  fallback = "/more",
  presentation = "push",
}: {
  title: string;
  hideClose?: boolean;
  right?: ReactNode;
  beforeClose?: () => void;
  fallback?: Href;
  presentation?: "modal" | "push";
}) => {
  const { options } = useLinkedScreen({ beforeClose, fallback, presentation });
  return (
    <Stack.Screen
      options={{
        ...options,
        title,
        headerLeft: hideClose ? () => null : options.headerLeft,
        ...(right === undefined ? {} : { headerRight: (): ReactNode => right }),
      }}
    />
  );
};

type LinkedScreenOptions = {
  fallback: Href;
  presentation: "push" | "modal";
  beforeClose?: (() => void) | undefined;
  busy?: boolean;
};

type FormAction = {
  label: string;
  /**
   * The form is at work, the one time its action is off. With something
   * missing it stays on, and `onPress` shows what: a grey button does not say.
   */
  busy: boolean;
  onPress: () => void;
};

/** Native stack's done items are iOS-only. */
export const linkedFormAction = ({ busy, label, onPress }: FormAction) =>
  Platform.OS === "ios"
    ? {
        unstable_headerRightItems: () => [
          {
            disabled: busy,
            label,
            onPress,
            type: "button",
            variant: "done",
          } as const,
        ],
      }
    : {
        headerRight: () => (
          <Button disabled={busy} onPress={onPress} variant="ghost">
            {label}
          </Button>
        ),
      };

export const useLinkedScreen = ({
  fallback,
  presentation,
  beforeClose,
  busy = false,
}: LinkedScreenOptions) => {
  const tabs = useTranslations("tabs");
  const colors = useAppColors();
  const router = useRouter();
  const navigation = useNavigation();
  const hasHistory = useCanGoBack();
  const leave = useLatestCallback((source: ExitSource) =>
    leaveLinkedScreen({
      beforeClose,
      busy,
      fallback,
      focused: navigation.isFocused(),
      router,
      source,
    }),
  );

  useFocusEffect(
    useCallback(() => {
      if (Platform.OS !== "android") {
        return undefined;
      }
      const subscription = BackHandler.addEventListener(
        "hardwareBackPress",
        () => leave("system"),
      );
      return () => subscription.remove();
    }, [leave]),
  );

  const showClose = presentation === "modal" || !hasHistory;
  return {
    completed: () => {
      leave("completed");
    },
    options: {
      headerBackVisible: !showClose,
      headerLeft: () =>
        showClose ? (
          <Button
            accessibilityLabel={tabs("close")}
            disabled={busy}
            hitSlop={8}
            onPress={() => leave("close")}
            size="icon-sm"
            variant="ghost"
          >
            <XIcon color={colors.text} size={22} />
          </Button>
        ) : null,
    },
  };
};

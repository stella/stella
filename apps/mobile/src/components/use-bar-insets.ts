import { useHeaderHeight } from "expo-router/react-navigation";
import { Platform } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { barInsets } from "@/state/bar-insets";

/** For a page that turns the system's own insets off: what the bars cover. */
export const useBarInsets = () =>
  barInsets({
    headerHeight: useHeaderHeight(),
    platform: Platform.OS,
    safeArea: useSafeAreaInsets(),
  });

import * as Haptics from "expo-haptics";
import { Platform } from "react-native";

import { readKeyboardStatus } from "@/native/keyboard-dictation";

const hapticsEnabled = (): boolean => {
  if (Platform.OS === "web") {
    return false;
  }
  const status = readKeyboardStatus();
  // Respect the user's explicit non-haptic setting when present.
  return status?.haptics !== "off";
};

/** Subtle selection tick for checkboxes, filters and toggles. */
export const selectionHaptic = (): void => {
  if (!hapticsEnabled()) {
    return;
  }
  void Haptics.selectionAsync().catch(() => undefined);
};

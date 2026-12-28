import { Platform } from "react-native";
import { useLocale } from "use-intl";

import { getUiLocaleDirection } from "@stll/locales";

// Native mirrors physical alignment in RTL, while web can infer direction from the first letter.
export const useTextStart = (): "start" | "left" | "right" => {
  const direction = getUiLocaleDirection(useLocale());
  if (Platform.OS !== "web") {
    return "start";
  }
  return direction === "rtl" ? "right" : "left";
};

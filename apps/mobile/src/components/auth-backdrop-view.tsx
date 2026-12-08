import { useState } from "react";

import { StyleSheet, useColorScheme } from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { Temporal } from "temporal-polyfill/full";

import {
  AUTH_GRADIENT_START,
  authGradientEndAt,
} from "@/components/auth-backdrop";
import { useAppColors } from "@/theme";

/**
 * The web sign-in's backdrop: the background, turning toward the sky of the
 * local time of day at the foot. The hour is read once, when the screen opens.
 */
export const AuthBackdrop = () => {
  const colors = useAppColors();
  const [hour] = useState(() => Temporal.Now.plainTimeISO().hour);
  const end = authGradientEndAt(
    hour,
    useColorScheme() === "dark" ? "dark" : "light",
  );
  return (
    <Svg pointerEvents="none" style={StyleSheet.absoluteFill}>
      <Defs>
        <LinearGradient id="auth-backdrop" x1="0" x2="0" y1="0" y2="1">
          <Stop offset={AUTH_GRADIENT_START} stopColor={colors.background} />
          <Stop offset={1} stopColor={end} />
        </LinearGradient>
      </Defs>
      <Rect fill="url(#auth-backdrop)" height="100%" width="100%" />
    </Svg>
  );
};

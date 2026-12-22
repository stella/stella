import { useState } from "react";

import {
  AccessibilityInfo,
  Animated,
  Easing,
  StyleSheet,
  useColorScheme,
  useWindowDimensions,
  View,
} from "react-native";

import { useMountEffect } from "@stll/ui/effects";

import heroGradientDark from "../../modules/device-privacy/ios/Resources/hero-gradient-dark.png";
import heroGradientLight from "../../modules/device-privacy/ios/Resources/hero-gradient-light.png";

/**
 * Matches `apps/landing/src/lib/animated-gradient.ts` (`IOS_GRADIENT_DURATION_MS`
 * and `IOS_GRADIENT_TRANSFORMS`): slow 20 s breathing drift over the exact
 * homepage hero gradient (`apps/landing/public/images/gradients/hero-*.svg`).
 */
const BREATH_DURATION_MS = 20_000;

export const FlutedBrandBackdrop = () => {
  const isDark = useColorScheme() === "dark";
  const { height, width } = useWindowDimensions();
  const [phase] = useState(() => new Animated.Value(0));

  useMountEffect(() => {
    let active = true;
    let loop: Animated.CompositeAnimation | null = null;
    void AccessibilityInfo.isReduceMotionEnabled()
      .then((reduced) => {
        if (!active || reduced) {
          return undefined;
        }
        loop = Animated.loop(
          Animated.timing(phase, {
            duration: BREATH_DURATION_MS,
            easing: Easing.inOut((t) => Easing.sin(t)),
            toValue: 1,
            useNativeDriver: true,
          }),
        );
        loop.start();
        return undefined;
      })
      .catch(() => undefined);
    return () => {
      active = false;
      loop?.stop();
    };
  });

  const translateX = phase.interpolate({
    inputRange: [0, 0.25, 0.5, 0.75, 1],
    outputRange: [
      -width * 0.02,
      width * 0.02,
      -width * 0.01,
      width * 0.03,
      -width * 0.02,
    ],
  });
  const translateY = phase.interpolate({
    inputRange: [0, 0.25, 0.5, 0.75, 1],
    outputRange: [
      -height * 0.03,
      height * 0.01,
      height * 0.03,
      -height * 0.02,
      -height * 0.03,
    ],
  });
  const scaleX = phase.interpolate({
    inputRange: [0, 0.25, 0.5, 0.75, 1],
    outputRange: [1.11, 1.04, 1.13, 1.06, 1.11],
  });
  const scaleY = phase.interpolate({
    inputRange: [0, 0.25, 0.5, 0.75, 1],
    outputRange: [1.05, 1.12, 1.06, 1.13, 1.05],
  });
  const rotate = phase.interpolate({
    inputRange: [0, 0.25, 0.5, 0.75, 1],
    outputRange: ["-0.6deg", "0.4deg", "-0.2deg", "0.5deg", "-0.6deg"],
  });

  return (
    <View
      pointerEvents="none"
      style={[StyleSheet.absoluteFill, { overflow: "hidden" }]}
    >
      <Animated.Image
        resizeMode="cover"
        source={isDark ? heroGradientDark : heroGradientLight}
        style={[
          StyleSheet.absoluteFill,
          {
            height: "100%",
            opacity: isDark ? 0.85 : 0.72,
            transform: [
              { translateX },
              { translateY },
              { scaleX },
              { scaleY },
              { rotate },
            ],
            width: "100%",
          },
        ]}
      />
    </View>
  );
};

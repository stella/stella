import { useRef, useState } from "react";

import {
  AccessibilityInfo,
  Keyboard,
  LayoutAnimation,
  Platform,
  useWindowDimensions,
  View,
} from "react-native";
import type { KeyboardEvent, KeyboardMetrics } from "react-native";

import { useLatestCallback, useMountEffect } from "@stll/ui/effects";

import { screenStyles } from "@/components/empty-state-screen";
import { keyboardOverlap } from "@/components/keyboard-overlap.logic";

/**
 * A screen whose bottom, a message box above all, rides above the keyboard.
 * It measures where it ends in the window rather than guessing it from a
 * header's height, so a pane beside a list and a window smaller than the
 * screen, as iPad windowed apps and Stage Manager have it, rise only by what
 * of them the keyboard covers. Android too draws the app from edge to edge,
 * and there leaves its window at full height under the keyboard.
 */
export const KeyboardAvoidingPane = ({ children }: React.PropsWithChildren) => {
  const view = useRef<React.ComponentRef<typeof View>>(null);
  const [shownAtMount] = useState(shownKeyboard);
  /** Where the keyboard ends up, while it is shown. */
  const keyboard = useRef<KeyboardMetrics | null>(shownAtMount);
  // Only the latest measure applies; an older one may answer after it.
  const measure = useRef(0);
  const [bottom, setBottom] = useState(0);
  const { height: windowHeight } = useWindowDimensions();

  const apply = useLatestCallback(
    (next: number, motion: KeyboardMotion | undefined) => {
      if (next === bottom) {
        return;
      }
      if (motion !== undefined && motion.duration > 0) {
        // The shortest animation React Native's layout animation accepts.
        const duration = Math.max(motion.duration, 10);
        LayoutAnimation.configureNext({
          duration,
          update: { duration, type: motion.easing },
        });
      }
      setBottom(next);
    },
  );

  const update = useLatestCallback((motion: KeyboardMotion | undefined) => {
    const frame = keyboard.current;
    measure.current += 1;
    if (frame === null) {
      apply(0, motion);
      return;
    }
    const request = measure.current;
    const settle = async (viewBottom: number) => {
      const next = await overlapOf(frame, viewBottom, windowHeight);
      if (request === measure.current) {
        apply(next, motion);
      }
    };
    view.current?.measureInWindow((_x, y, _width, height) => {
      void settle(y + height);
    });
  });

  // A keyboard already up when the screen opens is measured on its first
  // layout.
  useMountEffect(() => {
    // Undocked, split or floating, the keyboard covers nothing and iOS says
    // it hides; its frame changing alone would say otherwise.
    const subscriptions = [
      Keyboard.addListener(KEYBOARD_EVENTS.shows, (event) => {
        keyboard.current = event.endCoordinates;
        update(event);
      }),
      Keyboard.addListener(KEYBOARD_EVENTS.hides, (event) => {
        keyboard.current = null;
        update(event);
      }),
    ];
    return () => {
      for (const subscription of subscriptions) {
        subscription.remove();
      }
    };
  });

  return (
    <View
      onLayout={() => {
        // A window resized with the keyboard up has another part covered.
        if (keyboard.current !== null) {
          update(undefined);
        }
      }}
      ref={view}
      style={[screenStyles.screen, { paddingBottom: bottom }]}
    >
      {children}
    </View>
  );
};

/** Whether the keyboard is up, or on its way: what only takes its room can go. */
export const useKeyboardShown = (): boolean => {
  const [shown, setShown] = useState(() => Keyboard.isVisible());
  useMountEffect(() => {
    const subscriptions = [
      Keyboard.addListener(KEYBOARD_EVENTS.shows, () => {
        setShown(true);
      }),
      Keyboard.addListener(KEYBOARD_EVENTS.hides, () => {
        setShown(false);
      }),
    ];
    return () => {
      for (const subscription of subscriptions) {
        subscription.remove();
      }
    };
  });
  return shown;
};

/** How the keyboard moves into place, which the screen's bottom follows. */
type KeyboardMotion = Pick<KeyboardEvent, "duration" | "easing">;

/** iOS tells where the keyboard is going; Android only where it has gone. */
const KEYBOARD_EVENTS =
  Platform.OS === "ios"
    ? ({ hides: "keyboardWillHide", shows: "keyboardWillShow" } as const)
    : ({ hides: "keyboardDidHide", shows: "keyboardDidShow" } as const);

/**
 * With Prefer Cross-Fade Transitions on, iOS reports the keyboard's frame
 * at the window's top, which says nothing of where it is; the screen then
 * keeps its height, as React Native's own keyboard avoiding view does.
 */
const overlapOf = async (
  frame: KeyboardMetrics,
  viewBottom: number,
  windowHeight: number,
): Promise<number> =>
  frame.screenY === 0 && (await AccessibilityInfo.prefersCrossFadeTransitions())
    ? 0
    : keyboardOverlap({ keyboardTop: frame.screenY, viewBottom, windowHeight });

/** The keyboard's frame when it is up, as the screen opens. */
const shownKeyboard = (): KeyboardMetrics | null =>
  Keyboard.isVisible() ? (Keyboard.metrics() ?? null) : null;

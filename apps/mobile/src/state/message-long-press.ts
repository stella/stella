import type { AccessibilityActionInfo } from "react-native";

const LONG_PRESS_ACTION = "longpress";

type MessageLongPressProps = {
  readonly accessibilityActions: readonly AccessibilityActionInfo[];
  readonly onAccessibilityAction: (event: {
    readonly nativeEvent: { readonly actionName: string };
  }) => void;
  readonly onLongPress: () => void;
};

/**
 * What a control that opens a message's actions on a long press carries: the
 * touch long press and the screen reader's action of the same name, so a
 * VoiceOver or TalkBack user reaches them wherever a finger can. Spread onto
 * the message and onto every control inside it that takes its own press.
 */
export const messageLongPressProps = (
  onLongPress: (() => void) | undefined,
  label: string,
): Partial<MessageLongPressProps> =>
  onLongPress === undefined
    ? {}
    : {
        accessibilityActions: [{ name: LONG_PRESS_ACTION, label }],
        onAccessibilityAction: ({ nativeEvent }) => {
          if (nativeEvent.actionName === LONG_PRESS_ACTION) {
            onLongPress();
          }
        },
        onLongPress,
      };

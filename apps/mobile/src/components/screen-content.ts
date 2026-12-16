import type { ViewStyle } from "react-native";

/** Cap the column so content stays readable on an iPad or in a wide pane. */
export const READABLE_MAX_WIDTH = 960;

export const screenContentStyle = {
  alignSelf: "center",
  flexGrow: 1,
  gap: 20,
  maxWidth: READABLE_MAX_WIDTH,
  padding: 16,
  paddingTop: 24,
  width: "100%",
} satisfies ViewStyle;

/** Keep an empty card at its own height so the translucent bar's inset doesn't make it scroll. */
export const listContentStyle = (empty: boolean, bottomInset = 0) => ({
  ...screenContentStyle,
  flexGrow: empty ? 0 : screenContentStyle.flexGrow,
  paddingBottom: screenContentStyle.padding + bottomInset,
});

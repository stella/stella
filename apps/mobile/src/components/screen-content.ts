import type { ViewStyle } from "react-native";

/** Cap the column so content stays readable on an iPad or in a wide pane. */
export const READABLE_MAX_WIDTH = 960;

/** Horizontal margin shared by screen cards and hairline-divided lists. */
export const SCREEN_HORIZONTAL_PADDING = 20;

export const screenContentStyle = {
  alignSelf: "center",
  flexGrow: 1,
  gap: 20,
  maxWidth: READABLE_MAX_WIDTH,
  padding: 16,
  paddingHorizontal: SCREEN_HORIZONTAL_PADDING,
  paddingTop: 24,
  width: "100%",
} satisfies ViewStyle;

/** Card-based scroll lists that stack spaced cards rather than hairline rows. */
export const cardListContentStyle = (empty: boolean, bottomInset = 0) => ({
  ...screenContentStyle,
  flexGrow: empty ? 0 : screenContentStyle.flexGrow,
  paddingBottom: screenContentStyle.padding + bottomInset,
});

/**
 * Hairline-divided row lists: rows carry their own vertical padding and
 * separators, so the container adds no inter-row gap and starts cleanly below
 * the translucent navigation bar.
 */
export const listContentStyle = (empty: boolean, bottomInset = 0) =>
  ({
    alignSelf: "center",
    flexGrow: empty ? 0 : 1,
    maxWidth: READABLE_MAX_WIDTH,
    paddingBottom: 24 + bottomInset,
    paddingHorizontal: SCREEN_HORIZONTAL_PADDING,
    paddingTop: empty ? 16 : 8,
    width: "100%",
  }) satisfies ViewStyle;

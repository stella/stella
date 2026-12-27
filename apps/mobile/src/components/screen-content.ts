import type { ViewStyle } from "react-native";

/** Cap the column so content stays readable on an iPad or in a wide pane. */
export const READABLE_MAX_WIDTH = 960;

/** Horizontal margin shared by screen cards and lists. */
const SCREEN_HORIZONTAL_PADDING = 20;

/** Where a list starts below the bar, the same on every screen. */
export const LIST_PADDING_TOP = 8;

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

/**
 * Lists of rows (`@stll/ui/list`): each row draws its part of the surface, so
 * the container adds no gap between them and starts cleanly below the
 * translucent navigation bar.
 */
export const listContentStyle = (empty: boolean, bottomInset = 0) =>
  ({
    alignSelf: "center",
    flexGrow: empty ? 0 : 1,
    maxWidth: READABLE_MAX_WIDTH,
    paddingBottom: 24 + bottomInset,
    paddingHorizontal: SCREEN_HORIZONTAL_PADDING,
    paddingTop: empty ? 16 : LIST_PADDING_TOP,
    width: "100%",
  }) satisfies ViewStyle;

import { expect, test } from "bun:test";

import {
  cardListContentStyle,
  listContentStyle,
  READABLE_MAX_WIDTH,
  screenContentStyle,
} from "./screen-content";

test.each([false, true])(
  "row list content has no inter-row gap and keeps horizontal padding with or without a bottom inset (empty: %s)",
  (empty) => {
    const flexGrow = empty ? 0 : 1;
    const paddingTop = empty ? 16 : 8;
    expect(listContentStyle(empty)).toEqual({
      alignSelf: "center",
      flexGrow,
      maxWidth: READABLE_MAX_WIDTH,
      paddingBottom: 24,
      paddingHorizontal: 20,
      paddingTop,
      width: "100%",
    });
    const bottomInset = 28;
    expect(listContentStyle(empty, bottomInset)).toEqual({
      alignSelf: "center",
      flexGrow,
      maxWidth: READABLE_MAX_WIDTH,
      paddingBottom: 24 + bottomInset,
      paddingHorizontal: 20,
      paddingTop,
      width: "100%",
    });
  },
);

test.each([false, true])(
  "card list content keeps its screen padding and gap with or without a bottom inset (empty: %s)",
  (empty) => {
    const flexGrow = empty ? 0 : screenContentStyle.flexGrow;
    expect(cardListContentStyle(empty)).toEqual({
      ...screenContentStyle,
      flexGrow,
      paddingBottom: screenContentStyle.padding,
    });
    const bottomInset = 28;
    expect(cardListContentStyle(empty, bottomInset)).toEqual({
      ...screenContentStyle,
      flexGrow,
      paddingBottom: screenContentStyle.padding + bottomInset,
    });
  },
);

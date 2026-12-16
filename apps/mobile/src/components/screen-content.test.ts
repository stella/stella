import { expect, test } from "bun:test";

import { listContentStyle, screenContentStyle } from "./screen-content";

test.each([false, true])(
  "list content keeps its screen padding with or without a bottom inset (empty: %s)",
  (empty) => {
    const flexGrow = empty ? 0 : screenContentStyle.flexGrow;
    expect(listContentStyle(empty)).toEqual({
      ...screenContentStyle,
      flexGrow,
      paddingBottom: screenContentStyle.padding,
    });
    const bottomInset = 28;
    expect(listContentStyle(empty, bottomInset)).toEqual({
      ...screenContentStyle,
      flexGrow,
      paddingBottom: screenContentStyle.padding + bottomInset,
    });
  },
);

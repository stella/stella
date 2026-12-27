import { expect, test } from "bun:test";

import { listContentStyle, READABLE_MAX_WIDTH } from "./screen-content";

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

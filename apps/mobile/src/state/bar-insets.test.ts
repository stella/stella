import { expect, test } from "bun:test";

import { barInsets } from "./bar-insets";

// Heights measured on the simulators.
test.each([
  ["an iPhone's navigation bar", 101, { bottom: 83, top: 0 }, 101],
  ["an iPad's floating tab bar", 86, { bottom: 20, top: 150 }, 150],
])("an iOS page starts below %s", (_name, headerHeight, safeArea, top) => {
  expect(barInsets({ headerHeight, platform: "ios", safeArea })).toEqual({
    bottom: safeArea.bottom,
    top,
  });
});

test("an Android page already starts below its bar", () => {
  expect(
    barInsets({
      headerHeight: 88,
      platform: "android",
      safeArea: { bottom: 80, top: 24 },
    }),
  ).toEqual({ bottom: 80, top: 0 });
});

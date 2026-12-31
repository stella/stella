import { expect, test } from "bun:test";

import { APP_FRAME_SCOPE, matchedAppFrameScope } from "./-app-frame-scope";
import { selectAppFrame } from "./-app-frame.logic";

test("the nearest declared shell scope owns descendant matches", () => {
  expect(
    matchedAppFrameScope([
      { staticData: { appFrame: APP_FRAME_SCOPE.none } },
      { staticData: { appFrame: APP_FRAME_SCOPE.member } },
      { staticData: {} },
    ]),
  ).toBe(APP_FRAME_SCOPE.member);
  expect(
    matchedAppFrameScope([
      { staticData: { appFrame: APP_FRAME_SCOPE.member } },
      { staticData: { appFrame: APP_FRAME_SCOPE.none } },
    ]),
  ).toBe(APP_FRAME_SCOPE.none);
  expect(matchedAppFrameScope([])).toBe(APP_FRAME_SCOPE.none);
});

test("shell selection follows the declared scope", () => {
  const frameOf = (
    scope: (typeof APP_FRAME_SCOPE)[keyof typeof APP_FRAME_SCOPE],
  ) => selectAppFrame({ scope, hasRouteUser: true, publicKnowledge: true });
  expect(frameOf(APP_FRAME_SCOPE.member)).toBe("member");
  expect(frameOf(APP_FRAME_SCOPE.none)).toBe("none");
});

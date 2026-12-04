import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const FIXTURE = {
  sourcePath: ".oxlint-plugins/__fixtures__/third-party-notices.fixture.ts",
} as const;

test("reports a ported comment that no notice names", async () => {
  expect(
    await lintSingleRule(
      "third-party-notices",
      'thirdPartyNoticeCase({"file": "packages/a/src/x.ts", "comment": "Ported from alpha (MIT).", "packages": {"packages/a": {"published": "false"}}, "notices": {"NOTICE": "beta"}});',
      FIXTURE,
    ),
  ).toEqual([1]);
});

test("accepts a ported comment the root notice names", async () => {
  expect(
    await lintSingleRule(
      "third-party-notices",
      'thirdPartyNoticeCase({"file": "packages/a/src/x.ts", "comment": "Ported from alpha (MIT).", "packages": {"packages/a": {"published": "false"}}, "notices": {"NOTICE": "alpha, MIT"}});',
      FIXTURE,
    ),
  ).toEqual([]);
});

test("reports a published package whose notice is not shipped", async () => {
  expect(
    await lintSingleRule(
      "third-party-notices",
      'thirdPartyNoticeCase({"file": "packages/a/src/x.ts", "comment": "Adapted from alpha (MIT).", "packages": {"packages/a": {"published": "true", "files": ["dist"]}}, "notices": {"packages/a/NOTICE": "alpha"}});',
      FIXTURE,
    ),
  ).toEqual([1]);
});

test("reports a real comment naming a project no repository notice names", async () => {
  expect(
    await lintSingleRule(
      "third-party-notices",
      "/** Ported from unnamed-upstream-kit (MIT). */\nexport const x = 1;",
      { sourcePath: "scripts/third-party-notices-probe.ts" },
    ),
  ).toEqual([1]);
});

test("accepts a real comment the root notice backs", async () => {
  expect(
    await lintSingleRule(
      "third-party-notices",
      "/** Ported from t3code (MIT). */\nexport const x = 1;",
      { sourcePath: "scripts/third-party-notices-probe.ts" },
    ),
  ).toEqual([]);
});

test("rejects unreadable case arguments", async () => {
  expect(
    await lintSingleRule(
      "third-party-notices",
      "thirdPartyNoticeCase(view);",
      FIXTURE,
    ),
  ).toEqual([1]);
});

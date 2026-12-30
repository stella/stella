import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  instructionsWithWebSearch,
  LOCAL_RUN_WEB_SEARCH,
} from "@/api/handlers/chat/local-run-web-search-prompt";
import {
  installRecordingAnalytics,
  type RecordingAnalytics,
} from "@/api/tests/helpers/recording-telemetry";

let analytics: RecordingAnalytics;
beforeEach(() => {
  analytics = installRecordingAnalytics();
});
afterEach(() => {
  analytics.restore();
});

describe("the web search a run's instructions tell of", () => {
  test("follows the run, and reports nothing where the rule is there", () => {
    const instructions = `Before. ${LOCAL_RUN_WEB_SEARCH.off} After.`;
    expect(
      instructionsWithWebSearch({
        instructions,
        now: "unasked",
        written: "off",
      }),
    ).toBe(`Before. ${LOCAL_RUN_WEB_SEARCH.unasked} After.`);
    expect(
      instructionsWithWebSearch({ instructions, now: "off", written: "off" }),
    ).toBe(instructions);
    expect(analytics.exceptions()).toEqual([]);
  });

  test("a missing rule is reported, and the run keeps the text it has", () => {
    const instructions = "Instructions without the rule.";
    expect(
      instructionsWithWebSearch({
        instructions,
        now: "unasked",
        written: "asks",
      }),
    ).toBe(instructions);
    expect(
      analytics.exceptions().map(({ properties }) => properties),
    ).toMatchObject([{ "error.class": "LocalRunWebSearchRuleMissing" }]);
  });
});

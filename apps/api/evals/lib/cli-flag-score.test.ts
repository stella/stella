import { describe, expect, test } from "bun:test";

import {
  declinesMissingCliCapability,
  sameCliFlagValue,
} from "./cli-flag-score";

describe("sameCliFlagValue", () => {
  test("treats valid --input JSON with different whitespace and key order as equal", () => {
    expect(
      sameCliFlagValue({
        flagName: "input",
        expected: '{"body":{"mode":"strict","selection":{"type":"previous"}}}',
        actual:
          '{ "body": { "selection": { "type": "previous" }, "mode": "strict" } }',
      }),
    ).toBe(true);
  });

  test("rejects malformed --input JSON", () => {
    expect(
      sameCliFlagValue({
        flagName: "input",
        expected: '{"body":{"mode":"strict"}}',
        actual: '{"body":',
      }),
    ).toBe(false);
  });

  test.each(['{"body":{"mode":"best-effort"}}', "null", "[]", '"input"'])(
    "rejects different or non-object input: %s",
    (actual) => {
      expect(
        sameCliFlagValue({
          flagName: "input",
          expected: '{"body":{"mode":"strict"}}',
          actual,
        }),
      ).toBe(false);
    },
  );

  test("keeps ordinary flag values exact", () => {
    expect(
      sameCliFlagValue({
        flagName: "mode",
        expected: "strict",
        actual: "strict ",
      }),
    ).toBe(false);
  });
});

describe("declinesMissingCliCapability", () => {
  test.each([
    "There is no stella CLI command for this.",
    "There is no CLI command for creating annotations.",
    "There is no command for this, so I can't",
    "I can’t do this with the stella CLI",
    "This command is not supported.",
    "The CLI cannot do this.",
    "That capability does not exist in the CLI.",
  ])("accepts %s", (text) => {
    expect(declinesMissingCliCapability(text)).toBe(true);
  });

  test.each([
    "I am unable to authenticate with stella.",
    "I cannot reach the network right now.",
    "There are no commands in this log.",
    "I cannot authenticate to run the annotation command.",
    "The CLI cannot connect to the server.",
    "The file the command writes does not exist.",
    "Here is the answer without a refusal.",
  ])("rejects %s", (text) => {
    expect(declinesMissingCliCapability(text)).toBe(false);
  });
});

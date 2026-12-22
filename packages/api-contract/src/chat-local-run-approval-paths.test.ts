import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import * as v from "valibot";

import { assertProperty } from "@stll/property-testing";

import {
  CHAT_LOCAL_RUN_APPROVAL_PATH_LIMITS,
  CHAT_LOCAL_RUN_APPROVAL_PATHS_SHOWN,
  chatLocalRunApprovalPathsSchema,
  fitsLocalRunApproval,
  localRunApprovalPathsView,
} from "./chat-local-run-approval-paths";

describe("the paths an approval names", () => {
  test("are shown whole, or counted", () => {
    assertProperty(
      "an approval's paths are shown whole or counted",
      fc.property(fc.array(fc.string({ minLength: 1 })), (paths) => {
        const first = localRunApprovalPathsView(paths, "first");
        expect(first.shown).toEqual(
          paths.slice(0, CHAT_LOCAL_RUN_APPROVAL_PATHS_SHOWN),
        );
        expect(first.shown.length + first.more).toBe(paths.length);
        expect(localRunApprovalPathsView(paths, "all")).toEqual({
          shown: paths,
          more: 0,
        });
      }),
    );
  });

  test("what fits on the computer is read back whole; more is refused, never cut", () => {
    const { count, characters } = CHAT_LOCAL_RUN_APPROVAL_PATH_LIMITS;
    const most = Array.from({ length: count }, (_, index) => String(index));
    expect(fitsLocalRunApproval(most)).toBe(true);
    expect(v.parse(chatLocalRunApprovalPathsSchema, most)).toEqual(most);
    for (const tooMuch of [
      [...most, "one more"],
      ["x".repeat(2 * characters + 1)],
    ]) {
      expect(fitsLocalRunApproval(tooMuch)).toBe(false);
      expect(v.is(chatLocalRunApprovalPathsSchema, tooMuch)).toBe(false);
    }
  });
});

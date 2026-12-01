import { expect, test } from "bun:test";

import contract from "../fixtures/dictation-access.json" with { type: "json" };
import { isDictationAccess } from "../src/shared/dictation-access";

test("every access the native side names is read, and nothing else", () => {
  for (const access of contract) {
    expect(isDictationAccess(access)).toBe(true);
  }
  for (const other of ["", "enabled", "blockedByPolicy", null, true]) {
    expect(isDictationAccess(other)).toBe(false);
  }
});

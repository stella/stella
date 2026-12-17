import { expect, test } from "bun:test";

import {
  counterpartyNoteInput,
  groupNameInput,
} from "./inspector-text-input.logic";

test("inspector drafts enforce the native limit before trimming and never submit a prefix", () => {
  for (const [input, limit] of [
    [groupNameInput, 80],
    [counterpartyNoteInput, 2000],
  ] as const) {
    expect(input.maxLength).toBe(limit);
    expect(input.read("  ")).toBe("");
    expect(input.read(" a ")).toBe("a");
    const full = "x".repeat(limit);
    expect(input.read(full)).toBe(full);
    expect(input.read(`${full} `)).toBe("");
  }
});

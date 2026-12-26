import { describe, expect, test } from "bun:test";

import { getWordEditShortcut } from "@/features/chat/hooks/use-chat-user-context";

describe("getWordEditShortcut", () => {
  test("trims the Word edit shortcut", () => {
    expect(getWordEditShortcut({ wordEditShortcut: "  JD  " })).toBe("JD");
  });
});

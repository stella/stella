import { describe, expect, test } from "bun:test";

import { createUnsentWords } from "./chat-unsent-words";

const openCard = () => {
  const kept: string[] = [];
  const unsent = createUnsentWords((words) => {
    kept.push(words);
  });
  unsent.opened();
  return { kept, unsent };
};

describe("the unsent words of a question card", () => {
  test("are kept when it closes, blank ones never", () => {
    const { kept, unsent } = openCard();
    unsent.closed("");
    unsent.opened();
    unsent.closed("Both parties");
    expect(kept).toEqual(["Both parties"]);
  });

  test("are not kept while an answer carries them, or once it was taken", () => {
    const { kept, unsent } = openCard();
    unsent.sent("Both parties");
    unsent.closed("Both parties");
    expect(kept).toEqual([]);
  });

  test("are kept once, whether the refusal comes before or after it closes", () => {
    const before = openCard();
    const refusedOpen = before.unsent.sent("Both parties");
    refusedOpen();
    expect(before.kept).toEqual([]);
    before.unsent.closed("Both parties");
    refusedOpen();
    expect(before.kept).toEqual(["Both parties"]);

    const after = openCard();
    const refusedClosed = after.unsent.sent("Both parties");
    after.unsent.closed("Both parties");
    refusedClosed();
    refusedClosed();
    expect(after.kept).toEqual(["Both parties"]);
  });

  test("belong to the latest answer when an earlier one is refused late", () => {
    const { kept, unsent } = openCard();
    const firstRefused = unsent.sent("Tenant");
    unsent.sent("Both parties");
    unsent.closed("Both parties");
    firstRefused();
    expect(kept).toEqual([]);
  });

  test("are given up when discarded, until the card opens again", () => {
    const { kept, unsent } = openCard();
    unsent.discarded();
    unsent.closed("Tenant");
    unsent.opened();
    unsent.closed("Both parties");
    expect(kept).toEqual(["Both parties"]);
  });
});

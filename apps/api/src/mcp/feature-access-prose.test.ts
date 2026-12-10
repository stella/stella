import { expect, test } from "bun:test";

import { compareCodeUnit } from "@stll/collation";

import {
  scopeMcpDescriptorProse,
  scopeStaticMcpDescriptorProse,
} from "./feature-access-prose";

const hiddenSet = (...ids: string[]) => ({
  ids: new Set(ids),
  key: ids.toSorted(compareCodeUnit).join("\n"),
});

test("a shipped description scopes the same as an uncached one, per hidden set", () => {
  const description =
    "Lists matters. Pair it with draft_contract for a first draft. Then use share_matter to invite a colleague.";
  for (const hidden of [
    hiddenSet(),
    hiddenSet("draft_contract"),
    hiddenSet("share_matter"),
    hiddenSet("draft_contract", "share_matter"),
  ]) {
    const expected = scopeMcpDescriptorProse(description, hidden.ids);
    // The first call fills the memo and the second reads it.
    expect(scopeStaticMcpDescriptorProse(description, hidden)).toBe(expected);
    expect(scopeStaticMcpDescriptorProse(description, hidden)).toBe(expected);
  }
  expect(
    scopeStaticMcpDescriptorProse(description, hiddenSet("draft_contract")),
  ).toBe("Lists matters. Then use share_matter to invite a colleague.");
});

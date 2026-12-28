import { describe, expect, test } from "bun:test";

import { LIST_PURPOSES } from "@stll/api-contract/list-purposes";

import {
  PURPOSE_ITEM_TYPE,
  purposeOfEntries,
} from "@/routes/_protected.workspaces/$workspaceId/-list-purposes.logic";

describe("purposeOfEntries", () => {
  test("a list of one kind serves the purpose that starts with that kind", () => {
    for (const purpose of LIST_PURPOSES) {
      const itemType = PURPOSE_ITEM_TYPE[purpose];
      expect(purposeOfEntries([{ itemType }, { itemType }])).toBe(purpose);
    }
  });

  test("a mixed, empty or unknown list serves none in particular", () => {
    expect(purposeOfEntries([])).toBe("open");
    expect(
      purposeOfEntries([{ itemType: "event" }, { itemType: "fact" }]),
    ).toBe("open");
    expect(purposeOfEntries([{ itemType: null }])).toBe("open");
  });
});

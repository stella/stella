import { describe, expect, test } from "bun:test";

import {
  keepListWhileSearching,
  memoriesKeys,
} from "@/routes/_protected.settings/-queries/memories";

const base = {
  activeOrganizationId: "org_sample",
  scope: "user",
  status: "active",
  userId: "user_sample",
} as const;
const previousList = { pages: [] };

describe("memoriesKeys.list", () => {
  test("a search for any text is its own list, apart from the unsearched one", () => {
    const unsearched = memoriesKeys.list(base);
    for (const query of ["any-text", "null", "undefined", "fee"]) {
      expect(memoriesKeys.list({ ...base, query })).not.toEqual(unsearched);
    }
  });
});

describe("keepListWhileSearching", () => {
  test("keeps the list on screen while only the search changes", () => {
    expect(
      keepListWhileSearching(
        previousList,
        { queryKey: memoriesKeys.list({ ...base, query: "oscola" }) },
        memoriesKeys.list({ ...base, query: "oscola citations" }),
      ),
    ).toBe(previousList);
    expect(
      keepListWhileSearching(
        previousList,
        { queryKey: memoriesKeys.list(base) },
        memoriesKeys.list({ ...base, query: "fee" }),
      ),
    ).toBe(previousList);
  });

  test.each([
    { name: "another view", change: { status: "archived" } },
    { name: "another tab", change: { scope: "organization" } },
    { name: "another matter", change: { workspaceId: "ws_other" } },
  ] as const)("shows its own loading state for $name", ({ change }) => {
    expect(
      keepListWhileSearching(
        previousList,
        { queryKey: memoriesKeys.list({ ...base, workspaceId: "ws_sample" }) },
        memoriesKeys.list({ ...base, workspaceId: "ws_sample", ...change }),
      ),
    ).toBeUndefined();
  });

  test("has nothing to keep on the first load", () => {
    expect(
      keepListWhileSearching<typeof previousList>(
        undefined,
        undefined,
        memoriesKeys.list(base),
      ),
    ).toBeUndefined();
  });
});

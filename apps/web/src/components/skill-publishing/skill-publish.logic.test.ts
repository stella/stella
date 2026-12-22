import { describe, expect, test } from "bun:test";

import { skillFieldChanges, skillFileComparison } from "./skill-publish.logic";

const skill = (files: Record<string, string>, originals: string[] = []) => ({
  resources: Object.entries(files).map(([path, content]) => ({
    content,
    originalMediaType: originals.includes(path) ? "application/pdf" : undefined,
    path,
  })),
});

const published = skill(
  { "a.md": "Old", "b.md": "Kept", "scan.pdf": "Extracted" },
  ["scan.pdf"],
);

const file = {
  change: "changed",
  path: "a.md",
  publishedPath: null,
  textChanged: true,
  usedByBilling: false,
} as const;

describe("what the publish review compares", () => {
  test("a changed, added and deleted file against its published text", () => {
    const draft = skill({ "a.md": "New", "c.md": "Added" });
    expect(skillFileComparison({ draft, file, published })).toEqual({
      baseline: "Old",
      text: "New",
    });
    expect(
      skillFileComparison({
        draft,
        file: { ...file, change: "added", path: "c.md" },
        published,
      }),
    ).toEqual({ baseline: "", text: "Added" });
    expect(
      skillFileComparison({
        draft,
        file: { ...file, change: "deleted", path: "b.md", textChanged: false },
        published,
      }),
    ).toEqual({ baseline: "Kept", text: "" });
  });

  test("a renamed file only when its text changed too", () => {
    const draft = skill({ "z.md": "New" });
    const renamed = {
      ...file,
      change: "renamed",
      path: "z.md",
      publishedPath: "a.md",
    } as const;
    expect(skillFileComparison({ draft, file: renamed, published })).toEqual({
      baseline: "Old",
      text: "New",
    });
    expect(
      skillFileComparison({
        draft,
        file: { ...renamed, textChanged: false },
        published,
      }),
    ).toBeNull();
  });

  test("never the text extracted from a file kept as it was uploaded", () => {
    expect(
      skillFileComparison({
        draft: skill({}),
        file: { ...file, change: "deleted", path: "scan.pdf" },
        published,
      }),
    ).toBeNull();
  });
});

test("a changed detail is compared by its wording, the others are named", () => {
  expect(
    skillFieldChanges({
      changes: { fields: ["license", "command", "description"] },
      draft: { command: null, description: "New wording", name: "Same" },
      published: { command: "review", description: "Old", name: "Same" },
    }),
  ).toEqual({
    compared: [
      { baseline: "review", field: "command", text: "" },
      { baseline: "Old", field: "description", text: "New wording" },
    ],
    named: ["license"],
  });
});

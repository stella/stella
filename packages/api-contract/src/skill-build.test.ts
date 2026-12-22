import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  relocateSkillBuildFiles,
  SKILL_BUILD_LIMITS,
  skillBuildChecksSchema,
  type SkillBuildFolderEntry,
  skillBuildFoldersSchema,
  skillBuildRelocationProblem,
  type SkillBuildSource,
  skillBuildSourcesSchema,
} from "./skill-build";

const book = (title: string): SkillBuildSource => ({
  kind: "book",
  title,
  lawAsOf: null,
  note: null,
  reference: { type: "wanted" },
});

describe("skill build sources", () => {
  test("a reference belongs to its kind", () => {
    const statute = {
      kind: "statute",
      title: "Civil Procedure Act",
      lawAsOf: null,
      note: null,
      reference: { type: "library_edition", editionId: Bun.randomUUIDv7() },
    };
    expect(v.is(skillBuildSourcesSchema, [statute])).toBe(false);
    expect(v.is(skillBuildSourcesSchema, [{ ...statute, kind: "book" }])).toBe(
      true,
    );
  });

  test("a day that does not exist is refused", () => {
    expect(
      v.is(skillBuildSourcesSchema, [
        { ...book("Commentary"), lawAsOf: "2026-02-30" },
      ]),
    ).toBe(false);
  });

  test("the same source is listed once, and the count is bounded", () => {
    expect(v.is(skillBuildSourcesSchema, [book("A"), book("A")])).toBe(false);
    const many = (count: number) =>
      Array.from({ length: count }, (_, index) => book(`Book ${index}`));
    expect(
      v.is(skillBuildSourcesSchema, many(SKILL_BUILD_LIMITS.sources)),
    ).toBe(true);
    expect(
      v.is(skillBuildSourcesSchema, many(SKILL_BUILD_LIMITS.sources + 1)),
    ).toBe(false);
  });
});

describe("skill build folders", () => {
  test.each(["../secrets.md", "/etc/passwd", ".stella/manifest.json", "a//b"])(
    "refuse the unsafe path %s",
    (path) => {
      expect(
        v.is(skillBuildFoldersSchema, [{ type: "file", path, note: null }]),
      ).toBe(false);
    },
  );
});

describe("skill build checks", () => {
  test("only a corrected one carries the text before and after", () => {
    const base = { path: "references/a.md", citation: "§ 1" };
    expect(
      v.is(skillBuildChecksSchema, [{ ...base, state: "corrected" }]),
    ).toBe(false);
    expect(
      v.is(skillBuildChecksSchema, [
        { ...base, state: "checked", before: "x", after: "y" },
      ]),
    ).toBe(false);
    expect(
      v.is(skillBuildChecksSchema, [
        { ...base, state: "corrected", before: "x", after: "y" },
      ]),
    ).toBe(true);
  });

  test("the whole list is bounded in size, not only in count", () => {
    const long = "x".repeat(SKILL_BUILD_LIMITS.correctedTextChars);
    const checks = Array.from({ length: 200 }, (_, index) => ({
      state: "corrected",
      path: "references/a.md",
      citation: `§ ${index}`,
      before: long,
      after: long,
    }));
    expect(v.is(skillBuildChecksSchema, checks)).toBe(false);
    expect(v.is(skillBuildChecksSchema, checks.slice(0, 50))).toBe(true);
  });
});

const PROPOSAL: SkillBuildFolderEntry[] = [
  { type: "file", path: "SKILL.md", note: null },
  { type: "folder", path: "references/defence", note: "Defences" },
  { type: "file", path: "references/defence/traps.md", note: null },
  { type: "file", path: "references/defence/case-law.md", note: null },
  { type: "file", path: "references/filings/reply.md", note: null },
];

describe("a proposed file given another path", () => {
  test("a folder takes its files and their checks along", () => {
    const moved = relocateSkillBuildFiles(
      {
        folders: PROPOSAL,
        checks: [
          {
            state: "checked",
            path: "references/defence/traps.md",
            citation: "1",
          },
          { state: "unverified", path: "references/defence", citation: "2" },
          {
            state: "checked",
            path: "references/defence-old.md",
            citation: "3",
          },
        ],
      },
      { from: "references/defence", to: "references/filings/defence" },
    );
    expect(moved.folders.map(({ path }) => path)).toEqual([
      "SKILL.md",
      "references/filings/defence",
      "references/filings/defence/traps.md",
      "references/filings/defence/case-law.md",
      "references/filings/reply.md",
    ]);
    expect(moved.checks.map(({ path }) => path)).toEqual([
      "references/filings/defence/traps.md",
      "references/filings/defence",
      "references/defence-old.md",
    ]);
  });

  const file = "references/defence/traps.md";
  test.each([
    ["a free path", file, "references/defence/pitfalls.md", null],
    ["a taken file", file, "references/defence/case-law.md", "taken"],
    ["a folder named by its files", file, "references/filings", "taken"],
    ["a path under a file", file, "references/filings/reply.md/a.md", "taken"],
    ["the entry file", file, "SKILL.md", "taken"],
    ["a path under the entry file", file, "SKILL.md/traps.md", "taken"],
    ["an unsafe path", file, "references/../traps.md", "invalid"],
    [
      "the folder itself",
      "references/defence",
      "references/defence/old",
      "invalid",
    ],
    ["anywhere from a path that is gone", "gone.md", "a.md", "missing"],
  ] as const)("to %s", (_, from, to, problem) => {
    expect(skillBuildRelocationProblem(PROPOSAL, { from, to })).toBe(problem);
  });

  test("the entry file is a file whether or not the proposal lists it", () => {
    const unlisted = PROPOSAL.filter(({ path }) => path !== "SKILL.md");
    for (const to of ["SKILL.md", "SKILL.md/traps.md", "SKILL.md/a/b.md"]) {
      expect(skillBuildRelocationProblem(unlisted, { from: file, to })).toBe(
        "taken",
      );
    }
  });

  test("a folder may not push its files past the longest path", () => {
    expect(
      skillBuildRelocationProblem(PROPOSAL, {
        from: "references/defence",
        to: `references/${"x".repeat(SKILL_BUILD_LIMITS.pathChars - 15)}`,
      }),
    ).toBe("invalid");
  });
});

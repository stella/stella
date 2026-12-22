import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  SKILL_BUILD_LIMITS,
  skillBuildChecksSchema,
  skillBuildFoldersSchema,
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

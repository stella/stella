import { describe, expect, test } from "bun:test";

import {
  matchingSkillFiles,
  skillSwitcherFiles,
} from "./skill-file-switcher.logic";

const paths = (files: readonly { path: string }[]) =>
  files.map(({ path }) => path);

const change = (
  kind: "added" | "changed" | "deleted",
  path: string,
): NonNullable<
  Parameters<typeof skillSwitcherFiles>[0]["changes"]
>["files"][number] => ({
  change: kind,
  editorId: null,
  path,
  publishedPath: null,
  textChanged: true,
  usedByBilling: false,
});

describe("skillSwitcherFiles", () => {
  const files = skillSwitcherFiles({
    changes: {
      files: [
        change("deleted", "references/old.md"),
        change("added", "templates/dopis.md"),
        change("changed", "zaver.md"),
      ],
      instructionsChanged: true,
    },
    locale: "cs",
    resources: [
      { path: "zaver.md" },
      { path: "templates/dopis.md" },
      { path: "references/příloha.md" },
      { path: "references/metody/a.md" },
    ],
  });

  test("lists the instructions, then folders before files, then what is deleted", () => {
    expect(paths(files)).toEqual([
      "SKILL.md",
      "references/metody/a.md",
      "references/příloha.md",
      "templates/dopis.md",
      "zaver.md",
      "references/old.md",
    ]);
  });

  test("says what the draft did to each file", () => {
    expect(files.map((file) => file.change)).toEqual([
      "changed",
      undefined,
      undefined,
      "added",
      "changed",
      "deleted",
    ]);
  });

  test("the published copy carries no changes", () => {
    expect(
      skillSwitcherFiles({ changes: null, locale: "cs", resources: [] }),
    ).toEqual([
      {
        change: undefined,
        folder: "",
        name: "SKILL.md",
        path: "SKILL.md",
        previousPath: null,
      },
    ]);
  });

  test("a renamed file is found by its old name as well as its new one", () => {
    const renamed = skillSwitcherFiles({
      changes: {
        files: [
          {
            ...change("changed", "deadlines.md"),
            change: "renamed",
            publishedPath: "terms.md",
          },
        ],
        instructionsChanged: false,
      },
      locale: "cs",
      resources: [{ path: "deadlines.md" }],
    });
    expect(paths(matchingSkillFiles(renamed, "terms"))).toEqual([
      "deadlines.md",
    ]);
    expect(paths(matchingSkillFiles(renamed, "deadlines"))).toEqual([
      "deadlines.md",
    ]);
  });

  test("a search without diacritics finds a name with them", () => {
    expect(paths(matchingSkillFiles(files, "priloha"))).toEqual([
      "references/příloha.md",
    ]);
  });
});

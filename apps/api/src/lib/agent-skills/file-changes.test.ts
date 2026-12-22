import { describe, expect, test } from "bun:test";

import { isSkillFileTree, moveSkillFiles } from "./file-changes";

type Files = Readonly<Record<string, string>>;

/** Every file's text after the moves, by the path it ends up at. */
const move = async (files: Files, moves: Files): Promise<Files> => {
  const moved = await moveSkillFiles({
    files: Object.entries(files).map(([path, content]) => ({
      path,
      content,
      originalMediaType: null,
    })),
    moves: new Map(Object.entries(moves)),
    expectedUpdatedAt: "2026-01-01T00:00:00.000Z",
  });
  const changes = moved.unwrap();
  const after = new Map(Object.entries(files));
  for (const { path } of changes) {
    after.delete(path);
  }
  for (const { to, content } of changes) {
    if (to !== null && content !== null) {
      after.set(to, content);
    }
  }
  return Object.fromEntries(after);
};

/** SKILL.md after one file moves. */
const inbound = async (from: string, to: string, skill: string) => {
  const files = await move(
    { "SKILL.md": skill, [from]: "Text" },
    { [from]: to },
  );
  return files["SKILL.md"];
};

describe("links after a move", () => {
  test("a move rebases both sides and preserves labels, titles and external URLs", async () => {
    const link = (href: string) => `[terms](${href}#heading "see terms")`;
    const kept = [
      "[site](https://example.com/src/check.md)",
      "[nowhere](../absent.md)",
      "```md\n[quote](../assets/terms.md)\n```",
    ];
    const after = await move(
      {
        "SKILL.md": "Body",
        "src/check.md": [
          link("./terms.md"),
          link("../assets/terms.md"),
          "[skill](../SKILL.md)",
          "`src/terms.md`",
          ...kept,
        ].join("\n"),
        "src/terms.md": "Terms",
        "assets/terms.md": "Terms",
      },
      {
        "src/check.md": "docs/new folder/check.md",
        "src/terms.md": "docs/new folder/terms.md",
      },
    );
    expect(after["docs/new folder/check.md"]).toBe(
      [
        link("./terms.md"),
        link("../../assets/terms.md"),
        "[skill](../../SKILL.md)",
        "`docs/new folder/terms.md`",
        ...kept,
      ].join("\n"),
    );
    expect(after["SKILL.md"]).toBe("Body");
  });

  test("links, images, definitions and footnotes refer to the moved file", async () => {
    const render = (href: string) =>
      `[src/check.md](${href}) ![preview](${href}?v=2) [^1]\n\n[ref]: <${href}> "title"\n\n[^1]: [note](${href})`;
    expect(
      await inbound(
        "src/check.md",
        "new folder/check.md",
        render("src/check.md"),
      ),
    ).toBe(render("new%20folder/check.md"));
  });

  test.each([
    // An escaped or encoded name, and a linked image with two equal URLs.
    [
      "a(b).md",
      "new/with (brackets).md",
      "[x](a\\(b\\).md)",
      "[x](new/with%20%28brackets%29.md)",
    ],
    ["a&b.md", "c.md", "[x](a&amp;b.md)", "[x](c.md)"],
    ["terms.md", "c.md", "[x](te&#114;ms.md)", "[x](c.md)"],
    ["a.md", "b.md", "[![alt](a.md)](a.md)", "[![alt](b.md)](b.md)"],
    // A percent sign that starts no escape is part of the name.
    ["100%.md", "terms.md", "[x](100%.md)", "[x](terms.md)"],
    ["100%.md", "terms.md", "[x](100%25.md)", "[x](terms.md)"],
    ["100%.md", "terms.md", "[ref]: 100%.md#part", "[ref]: terms.md#part"],
    // The query and fragment stay as the author escaped them.
    ["a.md", "b.md", "[x](a.md#part\\))", "[x](b.md#part\\))"],
    ["a.md", "b.md", "[x](a.md?q=\\(1\\)#p)", "[x](b.md?q=\\(1\\)#p)"],
    ["a.md", "b.md", "[ref]: <a.md#a\\>b>", "[ref]: <b.md#a\\>b>"],
    ["a.md", "b`c.md", "`a.md`", "``b`c.md``"],
  ])("%s to %s in %s", async (from, to, before, after) => {
    expect(await inbound(from, to, before)).toBe(after);
  });
});

test("paths that unpack onto one another are no file tree", () => {
  expect(isSkillFileTree(["SKILL.md", "a/x.png", "a/y.md", "ab"])).toBe(true);
  expect(isSkillFileTree(["SKILL.md", "skill.md"])).toBe(false);
  expect(isSkillFileTree(["a/Logo.png", "a/logo.png"])).toBe(false);
  expect(isSkillFileTree(["A", "a/logo.png"])).toBe(false);
});

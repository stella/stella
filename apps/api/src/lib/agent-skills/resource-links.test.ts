import { expect, test } from "bun:test";

import { rewriteResourceLinks } from "./resource-links";

const paths = new Map([
  ["SKILL.md", "SKILL.md"],
  ["src/check.md", "docs/new folder/check.md"],
  ["src/terms.md", "docs/new folder/terms.md"],
  ["assets/terms.md", "assets/terms.md"],
]);

test("a move rebases both sides and preserves labels, titles and external URLs", () => {
  const link = (href: string) => `[terms](${href}#heading "see terms")`;
  const content = [
    link("./terms.md"),
    link("../assets/terms.md"),
    "[skill](../SKILL.md)",
    "[site](https://example.com/src/check.md)",
    "[nowhere](../absent.md)",
    "`src/terms.md`",
    "```md\n[quote](../assets/terms.md)\n```",
  ];
  expect(rewriteResourceLinks(content.join("\n"), "src/check.md", paths)).toBe(
    [
      link("./terms.md"),
      link("../../assets/terms.md"),
      "[skill](../../SKILL.md)",
      content[3],
      content[4],
      "`docs/new folder/terms.md`",
      content[6],
    ].join("\n"),
  );
});

test("inbound Markdown links, images and definitions refer to the moved file", () => {
  const render = (href: string) =>
    `[src/check.md](${href}) ![preview](${href}?v=2)\n\n[ref]: <${href}> "title"`;
  expect(rewriteResourceLinks(render("src/check.md"), "SKILL.md", paths)).toBe(
    render("docs/new%20folder/check.md"),
  );
});

test("linked images and escaped destinations change only the parsed URL spans", () => {
  const sources = new Map([...paths, ["a(b).md", "new/with (brackets).md"]]);
  const text = [
    "[![alt](src/check.md)](src/check.md)",
    "[terms](src/te&#114;ms.md)",
    "[list](a\\(b\\).md)",
    '[ref]: <a(b).md> "a(b).md"',
  ];
  expect(rewriteResourceLinks(text.join("\n\n"), "SKILL.md", sources)).toBe(
    [
      "[![alt](docs/new%20folder/check.md)](docs/new%20folder/check.md)",
      "[terms](docs/new%20folder/terms.md)",
      "[list](new/with%20%28brackets%29.md)",
      '[ref]: <new/with%20%28brackets%29.md> "a(b).md"',
    ].join("\n\n"),
  );
});

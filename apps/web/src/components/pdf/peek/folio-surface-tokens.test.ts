import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

const css = readFileSync(
  path.join(import.meta.dirname, "peek-docx.css"),
  "utf-8",
).replaceAll(/\/\*[\s\S]*?\*\//gu, "");

const rulesSettingFolioTokens = [
  ...css.matchAll(/(?<selectors>[^{}]+)\{(?<body>[^{}]*)\}/gu),
].flatMap(({ groups }) =>
  /--doc-[\w-]+\s*:/u.test(groups?.["body"] ?? "")
    ? [(groups?.["selectors"] ?? "").split(",").map((part) => part.trim())]
    : [],
);

// `.folio-root` declares every `--doc-*` token itself, so a value set anywhere
// else is dead: the toolbar's row then shows another grey than the pages lie on.
test("Folio's surface tokens are set on its root, on the preview or inside it", () => {
  expect(rulesSettingFolioTokens).toEqual([
    [".folio-docx-preview.folio-root", ".folio-docx-preview .folio-root"],
  ]);
});

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The engine emits its diff-mode classes but ships no stylesheet for them, so
// an unstyled class renders a change as plain text. Every diff class it emits
// must either have a rule in our stylesheet or be listed here with the reason
// it needs none.
const UNSTYLED_BY_DESIGN: ReadonlyMap<string, string> = new Map([
  ["md-diff-hunk", "container of the standalone diff's two sides"],
  ["md-diff-modified", "a changed live block; its gutter marker shows it"],
]);

const engineSource = readFileSync(
  fileURLToPath(import.meta.resolve("@vscode/markdown-editor")),
  "utf-8",
);
const stylesheet = readFileSync(
  new URL("markdown-hybrid-editor.css", import.meta.url),
  "utf-8",
);

const emittedDiffClasses = [
  ...new Set(engineSource.match(/md-diff-[a-z-]*[a-z]/gu)),
].toSorted();

describe("markdown hybrid editor diff styles", () => {
  test("the engine still emits diff classes", () => {
    expect(emittedDiffClasses).toContain("md-diff-del-rect");
    expect(emittedDiffClasses).toContain("md-diff-ins-rect");
  });

  test("every emitted diff class is styled or unstyled by design", () => {
    const unhandled = emittedDiffClasses.filter(
      (className) =>
        !UNSTYLED_BY_DESIGN.has(className) &&
        !new RegExp(`\\.${className}(?![a-z-])`, "u").test(stylesheet),
    );
    expect(unhandled).toEqual([]);
  });

  test("no class is both styled and listed as unstyled", () => {
    const listedButStyled = [...UNSTYLED_BY_DESIGN.keys()].filter((className) =>
      new RegExp(`\\.${className}(?![a-z-])`, "u").test(stylesheet),
    );
    expect(listedButStyled).toEqual([]);
  });
});

test("baseline text never covers the lines around it", () => {
  const baselineRule =
    /\.md-theme-stella \.md-diff-decoration \{(?<body>[^{}]*)\}/u.exec(
      stylesheet,
    );
  expect(baselineRule?.groups?.["body"]).toContain(
    "--md-block-active-background: transparent;",
  );
});

test("the editor is as tall with the focus as without it", () => {
  // The engine changes this one property, inline, as the focus comes and goes.
  expect(engineSource).toContain("paddingBlockEnd = this._focused.read(");
  const steady =
    /^\.md-editor\.md-theme-stella > \.md-editor-content \{(?<body>[^{}]*)\}/mu.exec(
      stylesheet,
    );
  expect(steady?.groups?.["body"]).toContain(
    "padding-block-end: 0 !important;",
  );
});

test("the engine's own content padding holds unless a host sets the inset", () => {
  const paddedContent = [
    ...stylesheet.matchAll(/^(?<selector>[^{}\n]+)\{(?<body>[^{}]*)\}/gmu),
  ].flatMap(({ groups }) =>
    groups?.["selector"]?.trim().endsWith(".md-editor-content") &&
    groups["body"]?.includes("padding")
      ? [groups["selector"].trim()]
      : [],
  );
  expect(paddedContent).toEqual([
    ".md-editor.md-theme-stella > .md-editor-content",
    ".markdown-host-inset .md-editor.md-theme-stella > .md-editor-content",
  ]);
});

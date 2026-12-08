import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import { READER_COPY_MODES } from "@stll/api-contract/legal-reader-annotations";

const sourceRoot = fileURLToPath(new URL("../", import.meta.url));
const sourceFiles = [
  ...new Bun.Glob("**/*.{ts,tsx}").scanSync(sourceRoot),
].filter((path) => !/\.(?:test|spec)\./u.test(path));

const MODES = READER_COPY_MODES.join("|");

// A copy format dispatched anywhere else is a second copy of how a quotation
// and its citation are written, free to drift from this one: a switch over
// the modes, a table of writers keyed by mode, or a mode-keyed object of
// functions. A plain check of one mode (`mode === "citationOnly"`) is no
// writer and passes.
const COPY_FORMAT_DISPATCH = [
  new RegExp(`case\\s+["'\`](?:${MODES})["'\`]`, "u"),
  /Record<\s*ReaderCopyMode\s*,\s*\(/u,
  new RegExp(
    `["']?\\b(?:${MODES})\\b["']?\\s*(?::\\s*(?:async\\s*)?\\(|\\()`,
    "u",
  ),
];

const dispatchesCopyFormats = (source: string): boolean =>
  COPY_FORMAT_DISPATCH.some((pattern) => pattern.test(source));

describe("copy format ownership", () => {
  test("only the selection copy text writes the copy formats", async () => {
    const writers: string[] = [];
    for (const file of sourceFiles) {
      if (
        dispatchesCopyFormats(await Bun.file(`${sourceRoot}${file}`).text())
      ) {
        writers.push(file);
      }
    }
    expect(writers).toEqual(["components/selection-toolbar-copy.logic.ts"]);
  });
});

test("a mode-keyed writer table counts as a writer, a check of one mode does not", () => {
  expect(
    dispatchesCopyFormats(
      "const WRITERS = { quoteWithCitation: (input) => input.quote };",
    ),
  ).toBe(true);
  expect(
    dispatchesCopyFormats(
      "const WRITERS: Record<ReaderCopyMode, (input: Input) => string> = {};",
    ),
  ).toBe(true);
  expect(dispatchesCopyFormats('switch (mode) { case "textOnly": }')).toBe(
    true,
  );
  expect(dispatchesCopyFormats('const quiet = mode === "citationOnly";')).toBe(
    false,
  );
  expect(
    dispatchesCopyFormats(
      'const LABELS = { quoteWithCitation: "legalReader.copyMenu.quoteWithCitation" };',
    ),
  ).toBe(false);
});

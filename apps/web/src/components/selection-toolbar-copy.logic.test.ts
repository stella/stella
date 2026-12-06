import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import { READER_COPY_MODES } from "@stll/api-contract/legal-reader-annotations";

const sourceRoot = fileURLToPath(new URL("../", import.meta.url));
const sourceFiles = [
  ...new Bun.Glob("**/*.{ts,tsx}").scanSync(sourceRoot),
].filter((path) => !/\.(?:test|spec)\./u.test(path));

// A copy format branched on anywhere else is a second copy of how a quotation
// and its citation are written, free to drift from this one.
const COPY_FORMAT_BRANCH = new RegExp(
  `(?:case\\s+|===\\s*|!==\\s*)["'\`](?:${READER_COPY_MODES.join("|")})["'\`]`,
  "u",
);

describe("copy format ownership", () => {
  test("only the selection copy text writes the copy formats", async () => {
    const writers: string[] = [];
    for (const file of sourceFiles) {
      if (
        COPY_FORMAT_BRANCH.test(await Bun.file(`${sourceRoot}${file}`).text())
      ) {
        writers.push(file);
      }
    }
    expect(writers).toEqual(["components/selection-toolbar-copy.logic.ts"]);
  });
});

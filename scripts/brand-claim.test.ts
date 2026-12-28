import { expect, test } from "bun:test";
import path from "node:path";

import { BRAND_CLAIM } from "../packages/brand/src/claim";
import { trackedPaths } from "../packages/scripts/src/git-tracked-paths";

const REPOSITORY = path.resolve(import.meta.dir, "..");
const OWNER = "packages/brand/src/claim.ts";
/** What can show a text: catalogs, components and pages. */
const SHOWS_TEXT = /\.(?:astro|html|json|swift|tsx?)$/u;

/** The words alone, so a copy with other punctuation is still a copy. */
const words = (text: string) =>
  text
    .toLocaleLowerCase("und")
    .replaceAll(/\\[nrt]|[^\p{Letter}\p{Mark}]+/gu, " ")
    .trim();

test("no app keeps a copy of the claim", async () => {
  const claims = Object.values(BRAND_CLAIM).map(words);
  const files = trackedPaths(REPOSITORY).filter(
    (file) => SHOWS_TEXT.test(file) && file !== OWNER,
  );
  const copies = await Promise.all(
    files.map(async (file) => {
      const text = words(await Bun.file(path.join(REPOSITORY, file)).text());
      return claims.some((claim) => text.includes(claim)) ? [file] : [];
    }),
  );
  expect(files.length).toBeGreaterThan(0);
  expect(copies.flat()).toEqual([]);
});

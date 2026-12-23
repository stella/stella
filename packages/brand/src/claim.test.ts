import { Glob } from "bun";
import { describe, expect, test } from "bun:test";
import path from "node:path";

import { UI_LOCALES } from "@stll/locales";

import { BRAND_CLAIM } from "./claim";

const REPOSITORY = path.resolve(import.meta.dir, "../../..");
/** Everything that holds an app's own texts. */
const TEXTS = new Glob("apps/*/src/i18n/**/*.{json,ts,tsx}");

/** The words alone, so a copy with other punctuation is still a copy. */
const words = (text: string) =>
  text
    .toLocaleLowerCase("und")
    .replaceAll(/[^\p{Letter}\p{Mark}\s]/gu, "")
    .replaceAll(/\s+/gu, " ")
    .trim();

describe("brand claim", () => {
  test("every interface language has one", () => {
    expect(Object.keys(BRAND_CLAIM).toSorted()).toEqual(
      [...UI_LOCALES].toSorted(),
    );
  });

  test("no app keeps a copy of its own", async () => {
    const claims = Object.values(BRAND_CLAIM).map(words);
    const copies: string[] = [];
    let files = 0;
    for await (const file of TEXTS.scan(REPOSITORY)) {
      files += 1;
      const text = words(await Bun.file(path.join(REPOSITORY, file)).text());
      if (claims.some((claim) => text.includes(claim))) {
        copies.push(file);
      }
    }
    expect(files).toBeGreaterThan(UI_LOCALES.length);
    expect(copies).toEqual([]);
  });
});

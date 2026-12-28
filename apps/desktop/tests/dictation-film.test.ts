import { describe, expect, test } from "bun:test";
import path from "node:path";

import { acceptDictationCleanup } from "@stll/api-contract/dictation-cleanup-model";

import {
  alignSpokenWords,
  dictationFilm,
} from "../src/onboarding/dictation-film";

const LANGS = path.join(import.meta.dir, "../src/i18n/langs");

type Catalog = { onboarding: { scenes: { heard: string; typed: string } } };

const catalogs = await Promise.all(
  [...new Bun.Glob("*.json").scanSync(LANGS)].map(async (file) => {
    const catalog: Catalog = await Bun.file(path.join(LANGS, file)).json();
    return { file, scenes: catalog.onboarding.scenes };
  }),
);

describe("the dictation film", () => {
  test("dropping the marked words leaves the typed sentence in every language", () => {
    expect(catalogs.length).toBeGreaterThan(1);
    for (const { file, scenes } of catalogs) {
      const words = alignSpokenWords(scenes.heard, scenes.typed);
      expect(
        words.flatMap(({ typed }) => (typed === null ? [] : [typed])).join(" "),
        file,
      ).toBe(scenes.typed);
      expect(
        words.filter(({ typed }) => typed === null).length,
        file,
      ).toBeGreaterThan(1);
    }
  });

  test("the typed sentence is an answer cleanup accepts for the words said", () => {
    for (const { file, scenes } of catalogs) {
      const accepted = acceptDictationCleanup(
        { segments: [{ bold: false, text: scenes.typed, type: "text" }] },
        { transcript: scenes.heard },
      );
      expect(accepted.isOk(), file).toBe(true);
    }
  });

  test("a word said twice is typed once", () => {
    expect(
      alignSpokenWords("um the the lease", "The lease.").map(
        ({ typed }) => typed,
      ),
    ).toEqual([null, "The", null, "lease."]);
  });

  test("every word is said before the sentence is typed", () => {
    const film = dictationFilm(3);
    expect(film.map(({ spoken }) => spoken)).toEqual([0, 1, 2, 3, 3, 3]);
    expect(film.at(-1)?.stage).toBe("typed");
  });
});

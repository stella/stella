import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

import { sha256Hex } from "@stll/sha256/node";

import {
  buildSharedSubjectTitles,
  OUTPUT_PATH,
  projectExport,
  PROVENANCE_PATH,
  readInputFiles,
  renderSharedSubjectTitles,
} from "../../../scripts/generate-shared-subject-titles";
import { SHARED_SUBJECT_TITLE_SOURCES } from "./shared-subject-titles.generated";
import {
  isSharedSubjectTitle,
  subjectTitleKey,
  subjectTitleOpenings,
} from "./subject-titles";

describe("the committed shared subject titles", () => {
  test("are what their committed inputs generate", async () => {
    const files = await readInputFiles();
    const rendered = renderSharedSubjectTitles(
      buildSharedSubjectTitles(files),
      files,
    );
    expect(await readFile(OUTPUT_PATH, "utf-8")).toBe(rendered);
    const sources: Readonly<Record<string, string>> =
      SHARED_SUBJECT_TITLE_SOURCES;
    expect(sources).toEqual({
      czeSha256: sha256Hex(files.CZE),
      svkSha256: sha256Hex(files.SVK),
    });
  });

  test("count the rows their provenance records", async () => {
    const files = await readInputFiles();
    const provenance: unknown = JSON.parse(
      await readFile(PROVENANCE_PATH, "utf-8"),
    );
    const rows = (text: string) => {
      let count = 0;
      for (
        let lf = text.indexOf("\n");
        lf !== -1 && lf < text.length - 1;
        lf = text.indexOf("\n", lf + 1)
      ) {
        count += 1;
      }
      return count;
    };
    expect(provenance).toMatchObject({
      rows: { CZE: rows(files.CZE), SVK: rows(files.SVK) },
    });
  });

  test.each([
    ["CZE", "o spotřebitelském úvěru"],
    ["CZE", "o odpadech"],
    ["CZE", "o dráhách"],
    ["SVK", "o energetike"],
  ] as const)("hold %s `%s`, borne by successive statutes", (country, key) => {
    expect(isSharedSubjectTitle(country, key)).toBe(true);
  });

  test("leave out a title only one statute bears", () => {
    expect(isSharedSubjectTitle("CZE", "o investičních pobídkách")).toBe(false);
  });
});

describe("a statute's subject title", () => {
  test.each([
    [
      "CZE",
      "145/2010 Sb., o spotřebitelském úvěru a o změně některých zákonů",
      "o spotřebitelském úvěru",
    ],
    [
      "CZE",
      " Sb., o spotřebitelském úvěru, ve znění pozdějších předpisů",
      "o spotřebitelském úvěru",
    ],
    [
      "CZE",
      "Zákon České národní rady o státní památkové péči",
      "o státní památkové péči",
    ],
    [
      "SVK",
      "o energetike a o zmene zákona č. 455/1991 Zb. o živnostenskom podnikaní",
      "o energetike",
    ],
    ["SVK", " Z. z. o rodine v znení neskorších predpisov", "o rodine"],
    [
      "CZE",
      "145/2010 Sb., o spotřebitelském úvěru a o změně některých zákonů",
      "o spotřebitelském úvěru",
    ],
    ["SVK", " Z. z. o rodine v znení neskorších predpisov", "o rodine"],
    [
      "CZE",
      "Zákon č. 257/2016 Sb., o spotřebitelském úvěru",
      "o spotřebitelském úvěru",
    ],
    ["CZE", "Zákon Federálního shromáždění o dráhách", "o dráhách"],
    [
      "SVK",
      "Zákon Národnej rady Slovenskej republiky o energetike",
      "o energetike",
    ],
    ["SVK", "o cenách a o změně některých zákonů", "o cenách"],
  ] as const)("of %s `%s` is `%s`", (country, title, key) => {
    expect(subjectTitleKey(country, title)).toBe(key);
  });

  test.each([
    ["CZE", "186/2020 Sb., kterým se mění zákon č. 257/2016 Sb."],
    ["CZE", "1/2000 Sb., o změně zákona č. 2/1999 Sb."],
    ["CZE", "3/2000 Sb., o doplnění a změně zákona č. 2/1999 Sb."],
    ["SVK", "o doplnení zákona č. 2/1999 Z. z."],
    ["SVK", "ktorým sa mení a dopĺňa zákon č. 251/2012 Z. z. o energetike"],
  ] as const)("of %s `%s` is none", (country, title) => {
    expect(subjectTitleKey(country, title)).toBeNull();
  });

  test("opens with each of its shorter forms", () => {
    expect(subjectTitleOpenings("o významné tržní síle")).toEqual([
      "o významné",
      "o významné tržní",
      "o významné tržní síle",
    ]);
  });
});

describe("an export's projection", () => {
  test("keeps one row per work and subject title, in work order", () => {
    expect(
      projectExport("CZE", {
        country: "CZE",
        rows: [
          [
            "https://www.e-sbirka.cz/eli/cz/sb/2016/257",
            "257/2016 Sb., o spotřebitelském úvěru",
          ],
          [
            "https://www.e-sbirka.cz/eli/cz/sb/2010/145",
            "145/2010 Sb., o  spotřebitelském úvěru a o změně některých zákonů",
          ],
          [
            "https://www.e-sbirka.cz/eli/cz/sb/2016/257",
            "257/2016 Sb., o spotřebitelském úvěru",
          ],
          [
            "https://www.e-sbirka.cz/eli/cz/sb/2020/186",
            "186/2020 Sb., kterým se mění zákon č. 257/2016 Sb.",
          ],
        ],
      }).text,
    ).toBe(
      [
        "work\ttitle",
        "2010/145\t145/2010 Sb., o spotřebitelském úvěru a o změně některých zákonů",
        "2016/257\t257/2016 Sb., o spotřebitelském úvěru",
        "",
      ].join("\n"),
    );
  });

  test("keeps a decomposed title, composed", () => {
    expect(
      projectExport("CZE", {
        country: "CZE",
        rows: [
          ["https://www.e-sbirka.cz/eli/cz/sb/1994/266", "Zákon o dráhách"],
        ],
      }).text,
    ).toBe(["work\ttitle", "1994/266\tZákon o dráhách", ""].join("\n"));
  });
});

import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { createStatutePath } from "@stll/api-contract/statute-route";
import { EU_CITATION_ANCHORS } from "@stll/legal-ast/statute-anchor-scheme";
import { parseEuWorkIdentifier } from "@stll/legal-atlas/eu-provision-citations";
import { assertProperty } from "@stll/property-testing";

import { nationalActFromEli } from "./act-address";
import { type LawAddress, parseLawAddress } from "./law-address";

const READER = "https://reader.example";
const read = (raw: string) => parseLawAddress(raw, new Set([READER]));

const day = fc
  .record({
    year: fc.integer({ min: 1993, max: 2099 }),
    month: fc.integer({ min: 1, max: 12 }),
    date: fc.integer({ min: 1, max: 28 }),
  })
  .map(({ year, month, date }) =>
    [
      String(year),
      ...[month, date].map((n) => String(n).padStart(2, "0")),
    ].join("-"),
  );
const act = fc.record({
  number: fc.integer({ min: 1, max: 9999 }),
  year: fc.integer({ min: 1993, max: 2025 }),
});
const section = fc.integer({ min: 1, max: 3000 });
const paragraph = fc.integer({ min: 1, max: 20 });

const corpusEliOf = (eli: string) =>
  (nationalActFromEli(eli) ?? panic("The act must be readable")).corpusEli;
const euEliOf = (celex: string) =>
  (parseEuWorkIdentifier(celex) ?? panic("The act must be readable")).eli;

describe("an act keeps its meaning in every form its publisher prints", () => {
  test("library.law-address.czech", () => {
    assertProperty(
      "library.law-address.czech",
      fc.property(act, day, section, paragraph, (cited, on, par, odst) => {
        const work = `${String(cited.year)}/${String(cited.number)}`;
        const steps = [`par_${String(par)}`, `odst_${String(odst)}`];
        const expected = {
          type: "national_act",
          jurisdiction: "CZE",
          corpusEli: corpusEliOf(`eli/cz/sb/${work}`),
          date: on,
          provision: { type: "anchor", anchor: steps.join("-") },
        } as const;
        for (const address of [
          `https://www.e-sbirka.cz/eli/cz/sb/${work}/${on}#${steps.join("-")}`,
          `https://e-sbirka.cz/sb/${work}/${on}?zalozka=text#${steps.join("-")}`,
          `https://www.e-sbirka.cz/sb/${work}/${on}#${steps.join("-")}:~:text=soud`,
          `https://opendata.eselpoint.cz/esel-esb/eli/cz/sb/${work}/${on}/dokument/norma/cast_1/hlava_2/${steps.join("/")}`,
        ]) {
          expect(read(address)).toEqual(expected);
        }
        expect(read(`https://www.e-sbirka.cz/sb/${work}`)).toEqual({
          ...expected,
          date: null,
          provision: { type: "whole_act" },
        });
      }),
    );
  });

  test("library.law-address.slovak", () => {
    assertProperty(
      "library.law-address.slovak",
      fc.property(act, day, section, paragraph, (cited, on, par, odst) => {
        const work = `${String(cited.year)}/${String(cited.number)}`;
        const compact = on.replaceAll("-", "");
        const anchor = `paragraf-${String(par)}.odsek-${String(odst)}`;
        const expected = {
          type: "national_act",
          jurisdiction: "SVK",
          corpusEli: corpusEliOf(`eli/sk/zz/${work}`),
          date: on,
          provision: { type: "anchor", anchor },
        } as const;
        for (const address of [
          `https://www.slov-lex.sk/pravne-predpisy/SK/ZZ/${work}/${compact}#${anchor}`,
          `https://www.slov-lex.sk/ezbierky/pravne-predpisy/SK/ZZ/${work}/${compact}#${anchor}`,
          `https://static.slov-lex.sk/static/SK/ZZ/${work}/${compact}.html#${anchor}`,
          `https://www.slov-lex.sk/eli/sk/zz/${work}/${compact}#${anchor}`,
        ]) {
          expect(read(address)).toEqual(expected);
        }
      }),
    );
  });

  test("library.law-address.eu", () => {
    assertProperty(
      "library.law-address.eu",
      fc.property(
        act,
        fc.constantFrom(["reg", "R"] as const, ["dir", "L"] as const),
        day,
        section,
        paragraph,
        ({ year, number }, [kind, letter], on, article, par) => {
          const celex = `${String(year)}${letter}${String(number).padStart(4, "0")}`;
          const work = `https://eur-lex.europa.eu/legal-content/CS/TXT/`;
          const path = `/eli/${kind}/${String(year)}/${String(number)}`;
          const steps = [`art_${String(article)}`, `par_${String(par)}`];
          const expected: LawAddress = {
            type: "eu_act",
            eli: euEliOf(`3${celex}`),
            celex: `3${celex}`,
            date: null,
            provision: {
              type: "anchor",
              anchor: steps.join(EU_CITATION_ANCHORS.segmentSeparator),
            },
          };
          for (const separator of [".", EU_CITATION_ANCHORS.segmentSeparator]) {
            expect(
              read(`http://data.europa.eu${path}/oj#${steps.join(separator)}`),
            ).toEqual(expected);
          }
          const anchor = steps.join(".");
          expect(read(`${work}?uri=CELEX:3${celex}#${anchor}`)).toEqual(
            expected,
          );
          expect(
            read(
              `http://data.europa.eu${path}/art_${String(article)}/par_${String(par)}/oj`,
            ),
          ).toEqual(expected);
          expect(
            read(`https://eur-lex.europa.eu${path}/oj/ces#${anchor}`),
          ).toEqual(expected);
          expect(
            read(
              `${work}HTML/?uri=CELEX%3A0${celex}-${on.replaceAll("-", "")}#${anchor}`,
            ),
          ).toEqual({ ...expected, date: on });
        },
      ),
    );
  });
});

// A page of the reader names its act, wording and provision.
test("library.law-address.reader", () => {
  assertProperty(
    "library.law-address.reader",
    fc.property(act, day, section, ({ number, year }, version, par) => {
      const route = {
        country: "cze",
        slug: `${String(number)}-${String(year)}-sb-vzorovy-zakon`,
        version,
      };
      expect(
        read(`${READER}${createStatutePath(route)}#par_${String(par)}`),
      ).toEqual({
        type: "reader_act",
        route,
        date: version,
        provision: { type: "anchor", anchor: `par_${String(par)}` },
      });
    }),
  );
});

// Any text is read without failing, and only law addresses as law.
test("library.law-address.total", () => {
  assertProperty(
    "library.law-address.total",
    fc.property(
      fc.oneof(
        fc.string(),
        fc.webUrl({ withFragments: true, withQueryParameters: true }),
      ),
      (raw) => {
        expect(["web", "not_understood", "other_act"]).toContain(
          read(raw).type,
        );
      },
    ),
  );
});

test.each([
  ["ecli:ECLI:EU:C:2090:317", { type: "decision", ecli: "ECLI:EU:C:2090:317" }],
  ["ecli:EU:C:2090:317", { type: "decision", ecli: "ECLI:EU:C:2090:317" }],
  [
    "https://e-justice.europa.eu/ecli/ECLI:CZ:NS:2090:1.CDO.1.2090.1",
    { type: "decision", ecli: "ECLI:CZ:NS:2090:1.CDO.1.2090.1" },
  ],
  [
    "https://eur-lex.europa.eu/legal-content/CS/TXT/?uri=ecli:ECLI:EU:C:2090:317",
    { type: "decision", ecli: "ECLI:EU:C:2090:317" },
  ],
  [
    "https://laws.example/eli/xx/act/2090/1/section/2",
    {
      type: "other_act",
      eli: "https://laws.example/eli/xx/act/2090/1/section/2",
    },
  ],
  // A wording named otherwise than by its day is not today's.
  [
    "https://www.slov-lex.sk/pravne-predpisy/SK/ZZ/2020/1/vyhlasene_znenie.html",
    { type: "not_understood" },
  ],
  ["https://www.e-sbirka.cz/", { type: "not_understood" }],
  ["ftp://laws.example/eli/xx/1", { type: "not_understood" }],
  ["https://example.com/eliska", { type: "web" }],
] as const)("%s", (raw, expected) => {
  expect(read(raw)).toEqual(expected);
});

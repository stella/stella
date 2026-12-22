/**
 * Which act a bare provision reference in a commentary is linked to, over
 * generated sentences. The acts and subjects are invented.
 */
import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import type { LibraryCitationEvidence } from "@stll/api-contract/library";
import { assertProperty } from "@stll/property-testing";

import { createSafeId } from "@/api/lib/branded-types";

import {
  type ActProvisions,
  extractLibraryRevisionCitations,
} from "./extract-citations";

const CZECH = {
  eli: "eli/cz/sb/2012/89",
  jurisdiction: "CZE",
  subsection: "odst.",
  connectors: [" a ", ", ", " až ", " nebo ", " resp. ", "–"],
  ownNames: [
    "o. z.",
    "OZ",
    "NOZ",
    "občanského zákoníku",
    "zákona č. 89/2012 Sb.",
  ],
  heads: ["zákona", "zák.", "vyhlášky", "nařízení"],
  known: [
    "o. s. ř.",
    "OSŘ",
    "zákoníku práce",
    "tr. zákoníku",
    "Listiny",
    "ZOK",
  ],
  numbered: ["zák. č. 391/1996 Sb.", "zákona č. 5/1999 Sb."],
  same: ["téhož zákona", "uvedené vyhlášky", "tehdejšího zákona"],
  adjectives: ["mlžného", "lučního", "dávného", "horního"],
  codes: ["řádu", "zákoníku", "zákona"],
  statements: ["upravuje DPH", "vylučuje, že", "platí i pro DPH"],
} as const;

const SLOVAK = {
  eli: "eli/sk/zz/1964/40",
  jurisdiction: "SVK",
  subsection: "ods.",
  connectors: [" a ", ", ", " až ", " alebo ", " resp. ", "–"],
  ownNames: ["OZ", "obč. zák.", "zákona č. 40/1964 Zb."],
  heads: ["zákona", "zák.", "vyhlášky", "nariadenia"],
  known: ["CSP", "C. s. p.", "Zák. práce", "ObZ"],
  numbered: ["zák. č. 391/1996 Z. z.", "zákona č. 5/1999 Z. z."],
  same: ["toho istého zákona", "uvedenej vyhlášky"],
  adjectives: ["hmlistého", "lúčneho", "dávneho", "horného"],
  codes: ["poriadku", "zákonníka", "zákona"],
  statements: ["upravuje DPH", "vylučuje, že", "platí aj pre DPH"],
} as const;

type Locale = typeof CZECH | typeof SLOVAK;

const SUBJECTS = ["o mlžných loukách", "o vzorech", "o hlídání mraků"];
/** Abbreviations no profile knows, in the shapes books print. */
const UNKNOWN_ABBREVIATIONS = ["ZoVz", "ZHM", "QXGB", "z. o v. m.", "ml. ř."];

/** `mlžného a lučního řádu`, `mlžného QXGB`: a rule book by its noun phrase. */
const ruleBook = ({ adjectives, codes }: Locale) =>
  fc
    .tuple(
      fc.constantFrom(...adjectives),
      fc.constantFrom("", ...adjectives.map((word) => ` a ${word}`)),
      fc.constantFrom(...codes),
    )
    .map(([first, second, code]) => `${first}${second} ${code}`);

const qualifiedAbbreviation = ({ adjectives }: Locale) =>
  fc
    .tuple(
      fc.constantFrom(...adjectives),
      fc.constantFrom("QXGB", "MLP", "ZoVz"),
    )
    .map((words) => words.join(" "));

const otherAct = (locale: Locale) =>
  fc.oneof(
    ruleBook(locale),
    qualifiedAbbreviation(locale),
    fc
      .tuple(fc.constantFrom(...locale.heads), fc.constantFrom(...SUBJECTS))
      .map(([head, subject]) => `${head} ${subject}`),
    fc.constantFrom(...locale.known),
    fc.constantFrom(...locale.numbered),
    fc.constantFrom(...locale.same),
    fc.constantFrom(...UNKNOWN_ABBREVIATIONS),
  );

const reference = (locale: Locale) =>
  fc
    .record({
      section: fc.integer({ min: 1, max: 400 }),
      suffix: fc.constantFrom("", "a"),
      subsection: fc.option(fc.integer({ min: 1, max: 9 }), { nil: null }),
      letter: fc.option(fc.constantFrom("a", "b", "g"), { nil: null }),
    })
    .map(
      ({ section, suffix, subsection, letter }) =>
        `§ ${String(section)}${suffix}${
          subsection === null
            ? ""
            : ` ${locale.subsection} ${String(subsection)}${
                letter === null ? "" : ` písm. ${letter})`
              }`
        }`,
    );

/** One reference, or several joined, some printed as bare numbers. */
const chain = (locale: Locale) =>
  fc
    .tuple(
      reference(locale),
      fc.array(
        fc.tuple(
          fc.constantFrom(...locale.connectors),
          fc.oneof(
            reference(locale),
            fc.integer({ min: 1, max: 400 }).map(String),
          ),
        ),
        { maxLength: 3 },
      ),
    )
    .map(([first, rest]) =>
      [first, ...rest.map(([connector, item]) => connector + item)].join(""),
    );

const locale = fc.constantFrom<Locale>(CZECH, SLOVAK);
const opening = fc.constantFrom("Podle ", "Srov. ", "(viz ", "");
const closing = fc.constantFrom(
  ".",
  ", což platí.",
  ") platí.",
  " platí obdobně.",
);

type ExtractArgs = {
  locale: Pick<Locale, "eli" | "jurisdiction">;
  text: string;
  evidence?: Extract<LibraryCitationEvidence, "heading" | "prose">;
  provisions?: ActProvisions;
};

const extract = async ({
  locale: { eli, jurisdiction },
  text,
  evidence = "prose",
  provisions = { type: "not_held" },
}: ExtractArgs) => {
  const base = {
    id: "b",
    anchorId: "b",
    plainText: text,
    inlines: [{ type: "text" as const, text }],
  };
  return (
    await extractLibraryRevisionCitations({
      sections: [
        {
          id: createSafeId<"librarySection">(),
          sectionIndex: 0,
          slug: "s",
          title: "s",
          scopeActEli: null,
          notes: [],
          blocks: [
            evidence === "heading"
              ? { ...base, type: "heading", level: 1 }
              : { ...base, type: "paragraph" },
          ],
        },
      ],
      workKind: "commentary",
      workPrimaryActEli: eli,
      editionPrimaryActEliOverride: null,
      jurisdiction,
      language: null,
      editorialCutoffDate: "2025-01-01",
      readActProvisions: async () =>
        await Promise.resolve(Result.ok(provisions)),
    })
  ).unwrap();
};

const sectionStarts = (text: string) =>
  [...text.matchAll(/§/gu)].map(({ index }) => index);

describe("the act a bare provision reference is linked to", () => {
  test("is never the book's where another act is named beside it", async () => {
    await assertProperty(
      "library reference beside another act is not the book's",
      fc.asyncProperty(
        locale.chain((chosen) =>
          fc.record({
            chosen: fc.constant(chosen),
            open: opening,
            references: chain(chosen),
            act: otherAct(chosen),
            shape: fc.constantFrom("after", "parenthesis", "before"),
            close: closing,
          }),
        ),
        async ({ chosen, open, references, act, shape, close }) => {
          const named = {
            after: `${references} ${act}`,
            parenthesis: `${references} (${act})`,
            before: `${act} ${references}`,
          }[shape];
          const text = `${open}${named}${close}`;
          const found = await extract({ locale: chosen, text });

          expect(
            found.filter(({ targetEli }) => targetEli === chosen.eli),
          ).toEqual([]);
          // Every printed reference is kept, linked or not.
          for (const start of sectionStarts(text)) {
            expect(
              found.some(
                ({ startOffset, endOffset }) =>
                  startOffset <= start && start < endOffset,
              ),
            ).toBe(true);
          }
        },
      ),
    );
  });

  test("is the book's where no act is named, or its own is", async () => {
    await assertProperty(
      "library reference naming no other act is the book's",
      fc.asyncProperty(
        locale.chain((chosen) =>
          fc.record({
            chosen: fc.constant(chosen),
            open: opening,
            references: chain(chosen),
            own: fc.option(
              fc.constantFrom(...chosen.ownNames, ...chosen.statements),
              { nil: null },
            ),
            close: closing,
          }),
        ),
        async ({ chosen, open, references, own, close }) => {
          const text = `${open}${references}${own === null ? "" : ` ${own}`}${close}`;
          const found = await extract({ locale: chosen, text });

          expect(found.length).toBeGreaterThan(0);
          for (const { targetEli } of found) {
            // A gazette number links to the publisher's own spelling.
            expect(targetEli).toContain(chosen.eli);
          }
        },
      ),
    );
  });

  test("is no act's where the book's act has no such provision", async () => {
    const provisions = {
      type: "provisions",
      anchors: new Set(["par_1", "par_2", "par_2-odst_1"]),
    } as const satisfies ActProvisions;
    const found = await extract({
      locale: CZECH,
      text: "Srov. § 2 odst. 1 a § 3.",
      provisions,
    });

    expect(
      found.map(({ resolutionStatus, targetEli, targetProvisionAnchor }) => ({
        resolutionStatus,
        targetEli,
        targetProvisionAnchor,
      })),
    ).toEqual([
      {
        resolutionStatus: "resolved",
        targetEli: CZECH.eli,
        targetProvisionAnchor: "par_2-odst_1",
      },
      {
        resolutionStatus: "unresolved",
        targetEli: null,
        targetProvisionAnchor: null,
      },
    ]);
  });

  test.each([
    ["a caption", "§ 12 Účinky zákona"],
    ["a caption in capitals", "§ 12 ÚČINKY ZÁKONA"],
    ["a short caption in capitals", "§ 12 LOUKY A MRAKY"],
    ["a caption in capitals before it", "MLŽNÁ LOUKA § 12–15"],
  ])("a heading's own provision is commented on beside %s", async (_, text) => {
    const [heading] = await extract({
      locale: CZECH,
      text,
      evidence: "heading",
    });
    expect(heading).toMatchObject({
      relation: "comments_on",
      resolutionStatus: "resolved",
      targetProvisionAnchor: "par_12",
    });
  });

  test.each([
    ["the act that amended it", "§ 12 ve znění zákona č. 397/1998 Sb."],
    ["a later sentence", "Viz § 12. Zákon č. 397/1998 Sb. platí."],
    ["a docket", "Viz § 12, 25 Cdo 1234/2020."],
    ["an open range", "Viz § 12 a násl."],
    ["ordinary abbreviations", "Viz srov. např. § 12."],
    ["a topic after a dash", "Viz § 12 - vzory a účel zákona."],
    ["the number of a note", "Viz § 12 občanského zákoníku12 a dále."],
  ])("stays the book's beside %s", async (_, text) => {
    const found = await extract({ locale: CZECH, text });
    expect(found.find(({ rawText }) => rawText === "§ 12")).toMatchObject({
      targetEli: CZECH.eli,
      targetProvisionAnchor: "par_12",
    });
  });

  test("an article is no provision of an act of sections", async () => {
    const [article] = await extract({
      locale: CZECH,
      text: "Podle čl. 6 platí.",
    });
    expect(article).toMatchObject({
      rawText: "čl. 6",
      resolutionStatus: "unresolved",
      targetEli: null,
    });
  });

  test.each([
    ["a year in its abbreviation", "Viz § 12 MlžZ 1994 a dále."],
    ["two capitals in parentheses", "Viz (§ 12 odst. 1 QX)."],
    ["a last period left out", "Viz (§ 12 ml. ř)."],
    ["its abbreviation in a list", "Viz § 12, 13 a § 14 ZoVz."],
  ])("is not the book's beside another act with %s", async (_, text) => {
    const found = await extract({ locale: CZECH, text });
    expect(found.length).toBeGreaterThan(0);
    expect(found.every(({ targetEli }) => targetEli === null)).toBe(true);
  });

  test("a second act's provision joined to the first is not the book's", async () => {
    const found = await extract({
      locale: CZECH,
      text: "Srov. § 3 zák. o vzorech a § 5, dále § 7.",
    });
    expect(found.map(({ rawText, targetEli }) => [rawText, targetEli])).toEqual(
      [
        ["§ 3", null],
        ["§ 5", null],
        ["§ 7", CZECH.eli],
      ],
    );
  });
});

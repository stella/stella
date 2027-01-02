/**
 * Which act a bare provision reference in a commentary is linked to, over
 * generated sentences. The acts and subjects are invented.
 */
import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import type { LibraryCitationEvidence } from "@stll/api-contract/library";
import { ADMITTED_PROVISION_PROFILES } from "@stll/legal-atlas/provision-citation-profiles";
import { assertProperty } from "@stll/property-testing";
import { Temporal } from "@stll/time";

import { createSafeId } from "@/api/lib/branded-types";

import type { ActProvisions } from "./cited-acts";
import { extractLibraryRevisionCitations } from "./extract-citations";
import { nothingStated } from "./section-statements";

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
  changes: [
    "ve znění zákona č. 397/1998 Sb.",
    "ve znění do účinnosti zákona č. 397/1998 Sb.",
    "ve znění před novelizací provedenou zákonem č. 397/1998 Sb.",
    "novelizovaného s účinností od 1. 7. 1999 zákonem č. 397/1998 Sb.",
    "jehož novelizace byla provedena zákonem č. 397/1998 Sb.",
    "doplněno v rámci novelizace provedené zák. č. 397/1998 Sb.",
    "vloženého do zákona novelou č. 397/1998 Sb.",
  ],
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
  changes: [
    "v znení zákona č. 397/1998 Z. z.",
    "v znení pred novelizáciou vykonanou zákonom č. 397/1998 Z. z.",
    "novelizovaného s účinnosťou od 1. 7. 1999 zákonom č. 397/1998 Z. z.",
    "doplneného novelou č. 397/1998 Z. z.",
    "vloženého do zákona zákonom č. 397/1998 Z. z.",
  ],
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
      [
        first,
        ...rest.map(([connector, item], index) =>
          // A range ascends; past the first, each bare end is the higher one.
          ["–", " až "].includes(connector) && /^\d/u.test(item)
            ? `${connector}${String((index + 1) * 1000 + Number(item))}`
            : connector + item,
        ),
      ].join(""),
    );

class EveryProvision extends Set<string> {
  override has(): boolean {
    return true;
  }
}

/** An act that has whatever a sentence cites. */
const EVERY_PROVISION = {
  type: "provisions",
  anchors: new EveryProvision(),
  absenceOf: () => "absent",
} as const satisfies ActProvisions;

const NOT_HELD = { type: "not_held" } as const satisfies ActProvisions;

/**
 * A list or a range as printed, with where each of its references starts. An
 * item that repeats no sign is printed after what the profile joins items by.
 */
const printedList = (chosen: Locale) => {
  const profile = ADMITTED_PROVISION_PROFILES[chosen.jurisdiction];
  const joints = [
    ", ",
    "–",
    ...[...profile.enumerationConnectors, ...profile.rangeConnectors].map(
      (word) => ` ${word} `,
    ),
  ];
  return fc
    .tuple(
      reference(chosen),
      fc.array(
        fc.tuple(
          fc.constantFrom(...joints),
          fc.oneof(
            reference(chosen),
            fc.integer({ min: 1, max: 400 }).map(String),
            fc
              .integer({ min: 1, max: 9 })
              .map((number) => `${chosen.subsection} ${String(number)}`),
            fc.constantFrom("a)", "b)"),
          ),
        ),
        { maxLength: 4 },
      ),
    )
    .map(([first, rest]) => {
      let text: string = first;
      const starts = [0];
      for (const [joint, item] of rest) {
        text += joint;
        starts.push(text.length);
        text += item;
      }
      return { text, starts };
    });
};

const heldProvisions = fc.oneof(
  fc.constant<ActProvisions>(NOT_HELD),
  fc
    .uniqueArray(
      fc
        .tuple(
          fc.integer({ min: 1, max: 400 }),
          fc.option(fc.integer({ min: 1, max: 9 }), { nil: null }),
        )
        .map(([section, subsection]) =>
          subsection === null
            ? `par_${String(section)}`
            : `par_${String(section)}-odst_${String(subsection)}`,
        ),
      { maxLength: 300 },
    )
    .map((anchors): ActProvisions => ({
      type: "provisions",
      anchors: new Set(anchors),
      absenceOf: () => "absent",
    })),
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
  locale: { eli: string | null; jurisdiction: string | null };
  text: string;
  evidence?: Extract<LibraryCitationEvidence, "heading" | "prose">;
  provisions?: ActProvisions;
  /** What acts other than the book's are read as. */
  others?: ActProvisions;
  language?: string | null;
  /** Paragraphs that come after the text in its section. */
  following?: readonly string[];
};

const extract = async ({
  locale: { eli, jurisdiction },
  text,
  evidence = "prose",
  provisions = EVERY_PROVISION,
  others = EVERY_PROVISION,
  language = null,
  following = [],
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
          stated: nothingStated(),
          notes: [],
          blocks: [
            evidence === "heading"
              ? { ...base, type: "heading", level: 1 }
              : { ...base, type: "paragraph" },
            ...following.map((paragraph, index) => ({
              id: `f${String(index)}`,
              anchorId: `f${String(index)}`,
              plainText: paragraph,
              inlines: [{ type: "text" as const, text: paragraph }],
              type: "paragraph" as const,
            })),
          ],
        },
      ],
      workKind: "commentary",
      workPrimaryActEli: eli,
      editionPrimaryActEliOverride: null,
      jurisdiction,
      language,
      editorialCutoffDate: "2025-01-01",
      extractedAt: Temporal.Now.instant(),
      readActProvisions: async (act) =>
        await Promise.resolve(
          Result.ok(
            eli !== null && act.eli.endsWith(eli) ? provisions : others,
          ),
        ),
    })
  ).unwrap();
};

const sectionStarts = (text: string) =>
  [...text.matchAll(/§/gu)].map(({ index }) => index);

describe("the act a bare provision reference is linked to", () => {
  test("library reference beside another act is not the book's", async () => {
    await assertProperty(
      "library reference beside another act is not the book's",
      fc.property(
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

  test("library reference naming no other act is the book's", async () => {
    await assertProperty(
      "library reference naming no other act is the book's",
      fc.property(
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

  test("library reference directly before an act number is that act's", async () => {
    await assertProperty(
      "library reference directly before an act number is that act's",
      fc.property(
        locale.chain((chosen) =>
          fc.record({
            chosen: fc.constant(chosen),
            before: fc.oneof(
              chain(chosen).map((text) => ({ text, isListOnly: true })),
              fc
                .oneof(
                  fc
                    .tuple(chain(chosen), otherAct(chosen))
                    .map((of) => of.join(" ")),
                  otherAct(chosen),
                )
                .map((text) => ({ text, isListOnly: false })),
            ),
            joint: fc.constantFrom(" a ", ", ", ". ", "; ", " (srov. "),
            cited: reference(chosen),
            head: fc.constantFrom(...chosen.heads),
            // Never one of the acts the text before it names.
            number: fc.integer({ min: 401, max: 999 }),
            between: fc.constantFrom(" ", ", ", " mění ", " a "),
            close: closing,
          }),
        ),
        async ({
          chosen,
          before: { text: before, isListOnly },
          joint,
          cited,
          head,
          number,
          between,
          close,
        }) => {
          const collection = chosen.jurisdiction === "CZE" ? "Sb." : "Z. z.";
          const act = `${head} č. ${String(number)}/2090 ${collection}`;
          const open = `Podle ${before}${joint}`;
          const text = `${open}${cited}${between}${act}${close}`;
          const [alone] = await extract({
            locale: chosen,
            text: `${cited} ${act}`,
          });
          const found = await extract({ locale: chosen, text });
          const provisions = found
            .filter(({ targetEli }) => targetEli === alone?.targetEli)
            .filter(({ targetProvisionAnchor: anchor }) => anchor !== null);

          expect(alone?.targetProvisionAnchor).toBeString();
          if (between === " ") {
            expect(provisions.at(-1)).toMatchObject({
              startOffset: open.length,
              rawText: `${cited} ${act}`,
              targetProvisionAnchor: alone?.targetProvisionAnchor,
            });
            // Only a list the reference closes shares its act.
            if (!isListOnly || ![" a ", ", "].includes(joint)) {
              expect(provisions).toHaveLength(1);
            }
          } else if (before.includes("§")) {
            // Among several references, only a direct one is told apart.
            expect(provisions).toEqual([]);
          }
        },
      ),
    );
  });

  test("library list before an act number is that act's, item by item", async () => {
    await assertProperty(
      "library list before an act number is that act's, item by item",
      fc.property(
        locale.chain((chosen) =>
          fc.record({
            chosen: fc.constant(chosen),
            open: opening,
            first: reference(chosen),
            rest: fc.array(
              fc.tuple(
                fc.constantFrom(...chosen.connectors).filter(
                  // The profiles join no list by it.
                  (joint) => joint !== " resp. ",
                ),
                fc.integer({ min: 1, max: 9 }),
                fc.boolean(),
              ),
              { maxLength: 4 },
            ),
            head: fc.constantFrom(...chosen.heads),
            number: fc.integer({ min: 401, max: 999 }),
            before: fc.option(fc.constantFrom(...chosen.known), { nil: null }),
            close: closing,
          }),
        ),
        async ({ chosen, open, first, rest, head, number, before, close }) => {
          // Letters are listed by letters; here each item counts sections or
          // subsections, upwards.
          const lead = first.replace(/ písm\. .\)$/u, "");
          let section = Number.parseInt(/\d+/u.exec(lead)?.at(0) ?? "", 10);
          let list = lead;
          const items = [lead];
          for (const [joint, step, isBare] of rest) {
            section += step;
            const item =
              isBare && !list.includes(chosen.subsection)
                ? String(section)
                : `§ ${String(section)}`;
            items.push(item);
            list += joint + item;
          }
          const collection = chosen.jurisdiction === "CZE" ? "Sb." : "Z. z.";
          const act = `${head} č. ${String(number)}/2090 ${collection}`;
          const governed = before === null ? "" : `${before} `;
          const found = await extract({
            locale: chosen,
            text: `${open}${governed}${list} ${act}${close}`,
          });
          const printed = items.map((item, index) =>
            index === items.length - 1 ? `${item} ${act}` : item,
          );
          const linked = found.filter(({ targetEli }) =>
            targetEli?.endsWith(`/2090/${String(number)}`),
          );
          // An act named before the list leaves all but its last item open.
          expect(linked.map(({ rawText }) => rawText)).toEqual(
            before === null ? printed : printed.slice(-1),
          );
          expect(found.map(({ rawText }) => rawText).toSorted()).toEqual(
            printed.toSorted(),
          );
        },
      ),
    );
  });

  test("library reference recognised is kept", async () => {
    await assertProperty(
      "library reference recognised is kept",
      fc.property(
        locale.chain((chosen) =>
          fc.record({
            chosen: fc.constant(chosen),
            open: opening,
            list: printedList(chosen),
            act: fc.option(
              fc.oneof(otherAct(chosen), fc.constantFrom(...chosen.ownNames)),
              { nil: null },
            ),
            close: closing,
            evidence: fc.constantFrom("heading" as const, "prose" as const),
            // A book on the act, on no act, or on one of another legal order.
            eli: fc.constantFrom(chosen.eli, null, "eli/reg/2016/679/oj"),
            provisions: fc.constantFrom(EVERY_PROVISION, NOT_HELD),
          }),
        ),
        async ({
          chosen,
          open,
          list,
          act,
          close,
          evidence,
          eli,
          provisions,
        }) => {
          const text = `${open}${list.text}${act === null ? "" : ` ${act}`}${close}`;
          const found = await extract({
            locale: { eli, jurisdiction: chosen.jurisdiction },
            text,
            evidence,
            provisions,
          });
          for (const at of list.starts) {
            const start = open.length + at;
            expect(
              found.filter(
                ({ startOffset, endOffset }) =>
                  startOffset <= start && start < endOffset,
              ),
            ).toHaveLength(1);
          }
        },
      ),
    );
  });

  test("library resolved provision exists in the act read", async () => {
    await assertProperty(
      "library resolved provision exists in the act read",
      fc.property(
        locale.chain((chosen) =>
          fc.record({
            chosen: fc.constant(chosen),
            list: printedList(chosen),
            act: fc.constantFrom("", ...chosen.ownNames, ...chosen.numbered),
            provisions: heldProvisions,
            others: heldProvisions,
          }),
        ),
        async ({ chosen, list, act, provisions, others }) => {
          const found = await extract({
            locale: chosen,
            text: `Podle ${list.text} ${act}.`,
            provisions,
            others,
          });
          for (const {
            resolutionStatus,
            targetEli,
            targetProvisionAnchor: anchor,
          } of found) {
            const read = targetEli === chosen.eli ? provisions : others;
            const exists =
              anchor !== null &&
              read.type === "provisions" &&
              read.anchors.has(anchor);
            expect(resolutionStatus).toBe(exists ? "resolved" : "unresolved");
          }
        },
      ),
    );
  });

  test("a provision of an act that is not held keeps the target it means", async () => {
    const found = await extract({
      locale: CZECH,
      text: "Srov. § 2 odst. 1 a 3 a § 7 zák. č. 5/1999 Sb.",
      provisions: NOT_HELD,
      others: NOT_HELD,
    });
    expect(
      found.map(({ resolutionStatus, targetEli }) => [
        resolutionStatus,
        targetEli,
      ]),
    ).toContainEqual(["unresolved", "eli/cz/sb/1999/5"]);

    const own = await extract({
      locale: CZECH,
      text: "Srov. § 2 odst. 1 a 3.",
      provisions: NOT_HELD,
    });
    expect(own).toMatchObject([
      {
        rawText: "§ 2 odst. 1",
        resolutionStatus: "unresolved",
        targetEli: CZECH.eli,
        targetProvisionAnchor: "par_2-odst_1",
      },
      {
        rawText: "3",
        targetReferenceLabel: "§ 2 odst. 3",
        resolutionStatus: "unresolved",
        targetEli: CZECH.eli,
        targetProvisionAnchor: "par_2-odst_3",
      },
    ]);
  });

  test("a deadline after a reference is not the end of a range", async () => {
    const found = await extract({
      locale: CZECH,
      text: "Podle § 312 do 15 dnů a podle § 12 až 14.",
    });
    expect(found.map(({ rawText, targetEli }) => [rawText, targetEli])).toEqual(
      [
        ["§ 312", CZECH.eli],
        ["15", null],
        ["§ 12", CZECH.eli],
        ["14", CZECH.eli],
      ],
    );
  });

  test("a failed read fails the run instead of answering for the act", async () => {
    const failed = await extractLibraryRevisionCitations({
      sections: [
        {
          id: createSafeId<"librarySection">(),
          sectionIndex: 0,
          slug: "s",
          title: "s",
          stated: nothingStated(),
          notes: [],
          blocks: [
            {
              id: "b",
              anchorId: "b",
              type: "paragraph",
              plainText: "Srov. § 2.",
              inlines: [{ type: "text", text: "Srov. § 2." }],
            },
          ],
        },
      ],
      workKind: "commentary",
      workPrimaryActEli: CZECH.eli,
      editionPrimaryActEliOverride: null,
      jurisdiction: "CZE",
      language: null,
      editorialCutoffDate: null,
      extractedAt: Temporal.Now.instant(),
      readActProvisions: async () =>
        await Promise.resolve(Result.err("connection lost")),
    });
    expect(failed.isErr()).toBe(true);
  });

  test("a subdivision the section does not have is not confirmed by it", async () => {
    const [found] = await extract({
      locale: CZECH,
      text: "Srov. § 2 odst. 9.",
      provisions: {
        type: "provisions",
        anchors: new Set(["par_2"]),
        absenceOf: () => "absent",
      },
    });
    expect(found).toMatchObject({
      resolutionStatus: "unresolved",
      targetProvisionAnchor: "par_2-odst_9",
    });
  });

  test("is no act's where the book's act has no such provision", async () => {
    const provisions = {
      type: "provisions",
      anchors: new Set(["par_1", "par_2", "par_2-odst_1"]),
      absenceOf: () => "absent",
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

  test("stays the book's act where the provision may be in a missing part", async () => {
    const [found] = await extract({
      locale: CZECH,
      text: "Srov. § 3.",
      provisions: {
        type: "provisions",
        anchors: new Set(["par_1"]),
        absenceOf: () => "unknown",
      },
    });
    expect(found).toMatchObject({
      targetEli: CZECH.eli,
      targetProvisionAnchor: "par_3",
    });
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
    [
      "the wording before an amendment",
      "§ 12 ve znění před novelizací provedenou zákonem č. 397/1998 Sb. platí.",
    ],
    ["the act that added it", "§ 12 (vložen novelou, zákonem č. 397/1998 Sb.)"],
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

  test("library provision is never linked to the act that changed it", async () => {
    await assertProperty(
      "library provision is never linked to the act that changed it",
      fc.property(
        locale.chain((chosen) =>
          fc.record({
            chosen: fc.constant(chosen),
            reference: reference(chosen),
            named: fc.constantFrom("", ` ${chosen.ownNames[0]}`, " ZoVz"),
            bracket: fc.constantFrom(" ", " ("),
            change: fc.constantFrom(...chosen.changes),
          }),
        ),
        async ({ chosen, reference: printed, named, bracket, change }) => {
          const found = await extract({
            locale: chosen,
            text: `Srov. ${printed}${named}${bracket}${change}, a dále.`,
          });
          const provisions = found.filter(
            ({ targetProvisionAnchor }) => targetProvisionAnchor !== null,
          );
          expect(
            provisions.every(({ targetEli }) => targetEli === chosen.eli),
          ).toBe(true);
          expect(provisions.length).toBe(named === " ZoVz" ? 0 : 1);
          expect(found.some(({ rawText }) => rawText.includes("397"))).toBe(
            true,
          );
        },
      ),
    );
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
    ["its name opening a sentence", "§ 12 Mlžného řádu platí."],
    ["only the word for an act", "Viz § 12 zákona."],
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

/**
 * Names an older act bore before the book's, with a year the older act was
 * in force and the first one a source settles the name in.
 */
const SHARED_NAMES = [
  {
    eli: "eli/cz/sb/2006/262",
    jurisdiction: "CZE",
    names: ["zákoníku práce", "ZP", "zák. práce"],
    now: "nyní",
    until: "ve znění účinném do",
    older: 2003,
    settled: 2012,
  },
  {
    eli: "eli/cz/sb/2012/89",
    jurisdiction: "CZE",
    names: ["občanského zákoníku", "OZ", "o. z.", "obč. zák.", "Obč. zák."],
    now: "v současné době podle ustanovení",
    until: "ve znění účinném do",
    older: 2010,
    settled: 2019,
  },
  {
    eli: "eli/sk/zz/2001/311",
    jurisdiction: "SVK",
    names: ["Zákonníka práce", "Zák. práce"],
    now: "teraz",
    until: "v znení účinnom do",
    older: 1999,
    settled: 2008,
  },
] as const;

/** Sources as books print them, by the year of the docket or the issue. */
const SOURCES = [
  (year: number) => `(Nejvyšší soud 99 Xy 12/${String(year)})`,
  (year: number) => `[KS 9 Xy 12/${String(year)}, Sbírka vzorů s. 40]`,
  (year: number) => `(Sbírka vzorů ${String(year)}, s. 40).`,
];
const UNDATED = "(Sbírka vzorů, s. 40)";

describe("a name with the number of its act", () => {
  test("a number that may open the next act of an enumeration links nothing", async () => {
    const found = await extract({
      locale: CZECH,
      text: "Podle § 52 občanského zákoníku, zákona č. 90/2012 Sb. a zvyku platí.",
    });
    expect(
      found.map(({ rawText, targetEli, targetProvisionAnchor }) => [
        rawText,
        targetEli,
        targetProvisionAnchor,
      ]),
    ).toEqual([
      ["č. 90/2012 Sb.", "eli/cz/sb/2012/90", null],
      ["§ 52", null, null],
    ]);
  });

  test("a changing act's number is not the changed act's", async () => {
    for (const change of [
      "změněného občanského zákoníku zákonem č. 460/2016 Sb.",
      "změněného občanského zákoníku zák. č. 460/2016 Sb.",
      "občanského zákoníku změněného zákonem č. 460/2016 Sb.",
      "občanského zákoníku, ve znění zákona č. 460/2016 Sb.",
      "občanského zákoníku (novela č. 460/2016 Sb.)",
    ]) {
      const found = await extract({
        locale: CZECH,
        text: `Podle § 52 ${change} platí.`,
      });
      expect(found.find(({ rawText }) => rawText === "§ 52")?.targetEli).toBe(
        CZECH.eli,
      );
    }
  });

  test("library link by a numbered name goes to that number", async () => {
    await assertProperty(
      "library link by a numbered name goes to that number",
      fc.property(
        fc
          .constantFrom(
            {
              locale: CZECH,
              older: "eli/cz/sb/1964/40",
              number: "č. 40/1964 Sb.",
              changed: ["novelizovaného", "změněného", "doplněného"],
              adjectives: CZECH.adjectives,
              names: ["občanského zákoníku", "zákoníku", "zákona", "OZ"],
            },
            {
              locale: { eli: "eli/sk/zz/2001/311", jurisdiction: "SVK" },
              older: "eli/sk/zz/1965/65",
              number: "č. 65/1965 Zb.",
              changed: ["novelizovaného", "zmeneného", "doplneného"],
              adjectives: SLOVAK.adjectives,
              names: ["Zákonníka práce", "zákonníka", "zákona"],
            },
          )
          .chain((act) =>
            fc.record({
              act: fc.constant(act),
              changed: fc.constantFrom("", ...act.changed),
              name: fc.constantFrom(...act.names),
              adjectives: fc.array(fc.constantFrom(...act.adjectives), {
                maxLength: 3,
              }),
            }),
          ),
        fc.constantFrom("§ 52", "§ 51 a § 52", "§ 51 a 52"),
        fc.constantFrom(
          [" ", ""],
          [", ", ""],
          [" (", ")"],
          [", zákon ", ""],
          [", zákona ", ""],
          [", zák. ", ""],
          [" (zákon ", ")"],
        ),
        async (
          { act, changed, name, adjectives },
          references,
          [before, behind],
        ) => {
          // An abbreviation takes no adjectives.
          const words = name === "OZ" ? [name] : [changed, ...adjectives, name];
          const found = await extract({
            locale: act.locale,
            text: `Podle ${references} ${words.filter(Boolean).join(" ")}${before}${act.number}${behind} platí.`,
          });
          const targets = found.map(({ targetEli }) => targetEli);
          expect(targets).not.toContain(act.locale.eli);
          expect(targets).toContain(act.older);
        },
      ),
    );
  });
});

/** What becomes of the one reference to the book's act in a passage. */
const outcomeOf = async ({
  law: { eli, jurisdiction },
  text,
  following = [],
}: {
  law: (typeof SHARED_NAMES)[number];
  text: string;
  following?: readonly string[];
}) => {
  const [found] = await extract({
    locale: { eli, jurisdiction },
    text,
    following,
  });
  expect(found?.rawText).toStartWith("§ 52");
  if (found?.targetEli === eli) {
    return "linked";
  }
  expect(found).toMatchObject({
    targetEli: null,
    resolutionStatus: "unresolved",
    resolutionReason: "act_name_shared",
  });
  return "open";
};

describe("a name an older act bore before the book's", () => {
  for (const law of SHARED_NAMES) {
    for (const name of law.names) {
      const passage = `Podle § 52 ${name} platí, že mlha stoupá.`;
      const dated = (year: number) =>
        `(Nejvyšší soud 99 Xy 12/${String(year)})`;
      const cases = [
        [
          "an old source in the next paragraph",
          passage,
          [dated(law.older)],
          "open",
        ],
        [
          "an old source in its own paragraph",
          `${passage} ${dated(law.older)}`,
          [],
          "open",
        ],
        [
          "an old source after another paragraph",
          passage,
          ["Louka je mokrá.", dated(law.older)],
          "open",
        ],
        ["a source without a year", passage, [UNDATED], "open"],
        [
          "a source from soon after the change",
          passage,
          [dated(law.settled - 1)],
          "open",
        ],
        ["a young source", passage, [dated(law.settled)], "linked"],
        [
          "a young source in its own paragraph",
          `${passage} ${dated(law.settled)}`,
          [],
          "linked",
        ],
        ["no source", passage, ["Louka je mokrá."], "linked"],
        [
          "the source of the next passage",
          passage,
          ["Z rozhodnutí:", dated(law.older)],
          "linked",
        ],
        [
          "the law in force beside an old source",
          `Srov. (${law.now} § 52 ${name}).`,
          [dated(law.older)],
          "linked",
        ],
        [
          "the wording of the older act",
          `§ 52 ${name} ${law.until} 1. 1. 1999 platí.`,
          [],
          "open",
        ],
      ] as const;
      for (const [title, text, following, expected] of cases) {
        test(`${name} beside ${title} is ${expected}`, async () => {
          expect(await outcomeOf({ law, text, following })).toBe(expected);
        });
      }
    }
  }

  test("a name only one act has borne is linked beside an old source", async () => {
    const [found] = await extract({
      locale: CZECH,
      text: "Podle § 52 NOZ platí, že mlha stoupá.",
      following: ["(Nejvyšší soud 99 Xy 12/2003)"],
    });
    expect(found?.targetEli).toBe(CZECH.eli);
  });

  test("legal writing's name for the newer act is no link to the older", async () => {
    const [found] = await extract({
      locale: { eli: "eli/cz/sb/1964/40", jurisdiction: "CZE" },
      text: "Podle § 52 obč. zák. platí, že mlha stoupá.",
    });
    expect(found).toMatchObject({
      targetEli: null,
      resolutionStatus: "unresolved",
    });
  });

  test("an act named by its number is linked beside an old source", async () => {
    const [found] = await extract({
      locale: CZECH,
      text: "Podle § 52 zákona č. 89/2012 Sb. platí, že mlha stoupá.",
      following: ["(Nejvyšší soud 99 Xy 12/2003)"],
    });
    expect(found?.targetEli).toBe(CZECH.eli);
  });

  test("library list by a shared name is read as its one reference is", async () => {
    await assertProperty(
      "library list by a shared name is read as its one reference is",
      fc.property(
        fc.constantFrom(...SHARED_NAMES).chain((law) =>
          fc.record({
            law: fc.constant(law),
            name: fc.constantFrom(...law.names),
            open: fc.constantFrom("Podle", law.now),
            wording: fc.constantFrom("", ` ${law.until} 1. 1. 1999`),
          }),
        ),
        fc.array(
          fc.record({
            joint: fc.constantFrom(", ", " a "),
            sign: fc.constantFrom("", "§ "),
            section: fc.integer({ min: 53, max: 90 }),
          }),
          { minLength: 1, maxLength: 3 },
        ),
        async ({ law, name, open, wording }, more) => {
          const targetsOf = async (list: string) =>
            (
              await extract({
                locale: law,
                text: `${open} ${list} ${name}${wording} platí.`,
                following: [`(Nejvyšší soud 99 Xy 12/${String(law.older)})`],
              })
            ).map(({ targetEli }) => targetEli);
          const [alone] = await targetsOf("§ 52");
          const list = more
            .map(
              ({ joint, sign, section }) => `${joint}${sign}${String(section)}`,
            )
            .join("");
          expect(await targetsOf(`§ 52${list}`)).toEqual(
            Array.from({ length: more.length + 1 }, () => alone ?? null),
          );
        },
      ),
    );
  });

  test("another member's own time is not the list's", async () => {
    const found = await extract({
      locale: CZECH,
      text: "Nyní § 52, dříve § 53 OZ platí.",
      following: ["(Nejvyšší soud 99 Xy 12/2003)"],
    });
    expect(found.map(({ targetEli }) => targetEli)).toEqual([CZECH.eli, null]);
  });

  test("library source is as old in every spelling of its docket", async () => {
    await assertProperty(
      "library source is as old in every spelling of its docket",
      fc.property(
        fc.constantFrom(...SHARED_NAMES),
        fc.integer({ min: 1, max: 9 }),
        fc.constantFrom("Cdo", "Tdo", "Obdo"),
        fc.integer({ min: 1, max: 900 }),
        fc.integer({ min: 1993, max: 2025 }),
        fc.constantFrom("", "NS SR ", "sp. zn. "),
        async (law, senate, register, number, year, court) => {
          const outcomeBy = async (docket: string) =>
            await outcomeOf({
              law,
              text: `Podle § 52 ${law.names[0]} platí, že mlha stoupá.`,
              following: [`(${court}${docket})`],
            });
          const tail = `${String(number)}/${String(year)}`;
          expect(await outcomeBy(`${String(senate)}${register}/${tail}`)).toBe(
            await outcomeBy(`${String(senate)} ${register} ${tail}`),
          );
        },
      ),
    );
  });

  test("library link by a shared name stays with a later source", async () => {
    await assertProperty(
      "library link by a shared name stays with a later source",
      fc.property(
        fc.constantFrom(...SHARED_NAMES).chain((law) =>
          fc.record({
            law: fc.constant(law),
            name: fc.constantFrom(...law.names),
          }),
        ),
        fc.constantFrom("Podle ", "Srov. ", "Nyní ", ""),
        fc.constantFrom(...SOURCES),
        fc.boolean(),
        fc.tuple(
          fc.integer({ min: 1970, max: 2025 }),
          fc.integer({ min: 1970, max: 2025 }),
        ),
        async ({ law, name }, open, source, isOwnParagraph, years) => {
          const [earlier, later] = years.toSorted((a, b) => a - b);
          const outcomeIn = async (year: number) => {
            const passage = `${open}§ 52 ${name} platí, že mlha stoupá.`;
            return await outcomeOf({
              law,
              text: isOwnParagraph ? passage : `${passage} ${source(year)}`,
              following: isOwnParagraph ? [source(year)] : [],
            });
          };
          if ((await outcomeIn(earlier ?? 0)) === "linked") {
            expect(await outcomeIn(later ?? 0)).toBe("linked");
          }
        },
      ),
    );
  });
});

/** What each name is linked to in a book on another act. */
const NAMES_OF_ONE_ACT = [
  { name: "o. s. ř.", eli: "eli/cz/sb/1963/99", term: "§" },
  { name: "o.s.ř.", eli: "eli/cz/sb/1963/99", term: "§" },
  { name: "OSŘ", eli: "eli/cz/sb/1963/99", term: "§" },
  { name: "obch. zák.", eli: "eli/cz/sb/1991/513", term: "§" },
  { name: "ObchZ", eli: "eli/cz/sb/1991/513", term: "§" },
  { name: "z.ř.s.", eli: "eli/cz/sb/2013/292", term: "§" },
  { name: "s. ř. s.", eli: "eli/cz/sb/2002/150", term: "§" },
  { name: "NOZ", eli: "eli/cz/sb/2012/89", term: "§" },
  { name: "ZOK", eli: "eli/cz/sb/2012/90", term: "§" },
  { name: "tr. zákoníku", eli: "eli/cz/sb/2009/40", term: "§" },
  { name: "InsZ", eli: "eli/cz/sb/2006/182", term: "§" },
  { name: "KatZ", eli: "eli/cz/sb/2013/256", term: "§" },
  { name: "LZPS", eli: "eli/cz/sb/1993/2", term: "čl." },
  {
    name: "Listiny základních práv a svobod",
    eli: "eli/cz/sb/1993/2",
    term: "čl.",
  },
  { name: "Ústavy ČR", eli: "eli/cz/sb/1993/1", term: "čl." },
] as const;

const LABOUR_CODE = { eli: "eli/cz/sb/2006/262", jurisdiction: "CZE" };

describe("a name one act bears in a book on another", () => {
  const targetOf = async (text: string) =>
    (
      (await extract({ locale: LABOUR_CODE, text })).find(({ rawText }) =>
        /^(?:§|čl\.) 12/u.test(rawText),
      ) ?? panic("The provision is cited")
    ).targetEli;

  for (const { name, eli, term } of NAMES_OF_ONE_ACT) {
    test(`${term} 12 ${name} is linked to its act`, async () => {
      expect(
        await extract({
          locale: LABOUR_CODE,
          text: `Podle ${term} 12 ${name} platí, že mlha stoupá.`,
        }),
      ).toMatchObject([
        {
          rawText: `${term} 12`,
          targetEli: eli,
          resolutionStatus: "resolved",
          actContextBasis: "explicit",
        },
      ]);
    });
  }

  test("library link by one act's name is open beside an older wording", async () => {
    const day = fc
      .date({
        min: new Date("1993-01-01T00:00:00Z"),
        max: new Date("2020-12-31T00:00:00Z"),
        noInvalidDate: true,
      })
      .map(
        (date) =>
          `${String(date.getUTCDate())}. ${String(date.getUTCMonth() + 1)}. ${String(date.getUTCFullYear())}`,
      );
    const act = fc
      .tuple(
        fc.integer({ min: 1, max: 600 }),
        fc.integer({ min: 1993, max: 2020 }),
      )
      .map(([number, year]) => `č. ${String(number)}/${String(year)} Sb.`);
    const wording = fc.oneof(
      // Said before the reference.
      fc
        .constantFrom(
          "Tehdejší",
          "Podle dřívějšího",
          "Podle původního znění",
          "Po zrušení",
          "Zrušení ustanovení",
          "Zrušené ustanovení",
          "Podle zrušeného ustanovení",
          "O zrušeném ustanovení",
          "Podle dosavadního znění",
        )
        .map((before) => ({ before, after: "" })),
      // Said after the name.
      fc
        .oneof(
          fc.constantFrom(
            "ve znění účinném v rozhodné době",
            "v rozhodném znění",
            "bylo zrušeno",
            "bylo vypuštěno",
            "ve znění platném v rozhodné době",
          ),
          fc
            .tuple(
              fc.constantFrom(
                "ve znění do",
                "ve znění před",
                "ve znění účinném do",
                "ve znění účinném k",
                "ve znění k",
                "ve znění ke dni",
                "ve znění platném do",
                "před účinností zákona ze dne",
              ),
              day,
            )
            .map((words) => words.join(" ")),
          fc
            .tuple(
              fc.constantFrom(
                "před novelou",
                "do novely",
                "před účinností zákona",
                "ve znění před novelou",
                "ve znění zákona",
              ),
              act,
            )
            .map((words) => words.join(" ")),
        )
        .map((after) => ({ before: "Podle", after })),
    );
    await assertProperty(
      "library link by one act's name is open beside an older wording",
      fc.property(
        fc.constantFrom(...NAMES_OF_ONE_ACT),
        wording,
        fc.boolean(),
        fc.boolean(),
        async ({ name, term }, { before, after }, bracketed, listed) => {
          const said = bracketed && after !== "" ? `(${after})` : after;
          const cited = listed ? `${term} 12 a ${term} 13` : `${term} 12`;
          const found = await extract({
            locale: LABOUR_CODE,
            text: `${before} ${cited} ${name} ${said} mlha stoupá.`,
          });
          const provisions = found.filter(({ rawText }) =>
            /^(?:§|čl\.) 1[23]/u.test(rawText),
          );
          expect(provisions).toHaveLength(listed ? 2 : 1);
          expect(provisions.map(({ targetEli }) => targetEli)).toEqual(
            provisions.map(() => null),
          );
        },
      ),
    );
  });

  test("words about a decision beside a name are not an older wording", async () => {
    for (const words of [
      "a zrušení rozhodnutí",
      "a dosavadní judikatura",
      "a zrušené rozhodnutí",
    ]) {
      expect(await targetOf(`Podle § 12 OSŘ ${words} platí.`)).toBe(
        "eli/cz/sb/1963/99",
      );
    }
  });

  test("the wording in force beside a name is not an older one", async () => {
    for (const words of ["ve znění pozdějších předpisů", "v platném znění"]) {
      expect(await targetOf(`Podle § 12 OSŘ ${words} platí.`)).toBe(
        "eli/cz/sb/1963/99",
      );
    }
  });

  test("library link by one act's name needs it to stand alone", async () => {
    // What follows can narrow the name or replace it by another act's.
    const narrowing = fc.oneof(
      fc.constantFrom(
        "SR",
        "EU",
        "(SR)",
        "OSN",
        "Slovenské republiky",
        "(Slovenská republika)",
        "Evropské unie",
        "z roku 1950",
        "z r. 1950",
        "(z roku 1950)",
        "od 1. 1. 2014",
        "1950",
        "(1950)",
        "(142/1950)",
        "142/1950",
        "č. 142/1950",
        ", zák. č. 142/1950 Sb.,",
        "ve znění zák. č. 30/2000 Sb.",
        "(ve znění zák. č. 30/2000 Sb.)",
        "ve znění vyhl. č. 30/2000 Sb.",
        "ve znění č. 30/2000",
        "novelizovaného zák. č. 30/2000 Sb.",
      ),
    );
    const harmless = fc.constantFrom(
      "platí",
      ", které platí",
      "a § 14 mlha",
      "v platném znění",
      "; mlha",
      ") mlha",
    );
    await assertProperty(
      "library link by one act's name needs it to stand alone",
      fc.property(
        fc.constantFrom(...NAMES_OF_ONE_ACT),
        fc.oneof(
          narrowing.map((words) => ({ words, isOpen: true })),
          harmless.map((words) => ({ words, isOpen: false })),
        ),
        async ({ name, eli, term }, { words, isOpen }) => {
          expect(
            await targetOf(`Podle ${term} 12 ${name} ${words} platí.`),
          ).toBe(isOpen ? null : eli);
        },
      ),
    );
  });

  test("an ordinary word is a name only where nothing goes on", async () => {
    for (const text of [
      "Podle čl. 12 Listiny.",
      "Platí to (čl. 12 Listiny).",
      "Podle čl. 12 Listiny, který platí.",
    ]) {
      expect(await targetOf(text)).toBe("eli/cz/sb/1993/2");
    }
    for (const text of [
      "Podle čl. 12 Listiny práv EU platí.",
      "Podle čl. 12 Listiny OSN platí.",
      "Podle čl. 12 Listiny (EU) platí.",
      "Podle čl. 12 Listiny základních práv Evropské unie platí.",
      "Podle čl. 12 Listiny vlastníků platí.",
    ]) {
      expect(await targetOf(text)).not.toBe("eli/cz/sb/1993/2");
    }
  });

  test("another act's number behind the name leaves it open", async () => {
    for (const number of [
      ", zák. č. 40/1964 Sb.,",
      ", č. 40/1964 Sb.,",
      " (č. 40/1964 Sb.)",
    ]) {
      expect(await targetOf(`Podle § 12 OSŘ${number} platí.`)).toBeNull();
    }
    expect(await targetOf("Podle § 12 OSŘ (č. 99/1963 Sb.) platí.")).toBe(
      "eli/cz/sb/1963/99",
    );
  });

  test("every provision of a list is linked to the act that closes it", async () => {
    expect(
      (
        await extract({
          locale: LABOUR_CODE,
          text: "Srov. § 12 a § 13 odst. 2 o. s. ř.",
        })
      ).map(({ targetEli }) => targetEli),
    ).toEqual(["eli/cz/sb/1963/99", "eli/cz/sb/1963/99"]);
  });

  test("a name of a list of articles links no section and no other list", async () => {
    for (const text of [
      "Podle § 12 Listiny platí.",
      "Podle čl. 12 OSŘ platí.",
      "Podle čl. 12 Listiny EU platí.",
      "Podle čl. 12 a zveřejněné Listiny platí.",
      "Podle čl. 12 Ústavy SR platí.",
    ]) {
      expect(await targetOf(text)).toBeNull();
    }
  });

  test("the charter of the Union is not the national one", async () => {
    expect(
      await targetOf("Podle čl. 12 Listiny základních práv EU platí."),
    ).toBe("eli/treaty/char_2016/oj");
  });

  test("library link by one act's name needs the name directly after", async () => {
    await assertProperty(
      "library link by one act's name needs the name directly after",
      fc.property(
        fc.constantFrom(...NAMES_OF_ONE_ACT),
        fc.array(fc.constantFrom("mlžného", "cizího", "dávného", "lučního"), {
          maxLength: 2,
        }),
        async ({ name, eli, term }, between) => {
          expect(
            await targetOf(
              `Podle ${[term, "12", ...between, name].join(" ")}.`,
            ),
          ).toBe(between.length === 0 ? eli : null);
        },
      ),
    );
  });

  for (const name of ["OZ", "o. z.", "obč. zák.", "tr. zák.", "tr. ř.", "SŘ"]) {
    test(`§ 12 ${name} is open: two acts bore the name`, async () => {
      expect(await targetOf(`Podle § 12 ${name} platí.`)).toBeNull();
    });
  }
});

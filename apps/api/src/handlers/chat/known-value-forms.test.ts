import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { createPipelineContext } from "@stll/anonymize";
import { assertProperty } from "@stll/property-testing";
import { sha256Hex } from "@stll/sha256/node";
import { escapeRegExp, normalizeUnicode } from "@stll/text-normalize";

import {
  knownNamesOf,
  knownValueRangesIn,
  knownValuesOf,
  NAME_FORM_LANGUAGES,
  namePlacesIn,
} from "@/api/handlers/chat/known-value-forms";
import { renderMemoryBlock } from "@/api/handlers/chat/memory-context";
import {
  readingsOf,
  spelledRangesIn,
  valueSpellingsOf,
} from "@/api/handlers/chat/same-value";
import type { TextRange } from "@/api/handlers/chat/same-value";
import {
  deanonymizeFromBoundary,
  prepareTextForThirdParty,
} from "@/api/handlers/chat/third-party-boundary";
import type { ChatThirdPartyBoundary } from "@/api/handlers/chat/third-party-boundary";
import { toSafeId } from "@/api/lib/branded-types";
import { isRecord } from "@/api/lib/type-guards";
import { anonymizeTextFields } from "@/api/mcp/anonymization";

type NameFormLanguage = (typeof NAME_FORM_LANGUAGES)[number];

/** A boundary that runs the real detector. */
const createBoundary = (): Extract<
  ChatThirdPartyBoundary,
  { type: "anonymized" }
> => ({
  anonymizationScopeId: "workspace-A",
  excludedCanonicals: Promise.resolve([]),
  gazetteerEntries: Promise.resolve([]),
  keeping: { type: "request" },
  historicalRedactionMap: new Map(),
  literalPlaceholderAliases: new Map(),
  organizationId: toSafeId<"organization">(
    "11111111-1111-4111-8111-111111111111",
  ),
  pipelineContext: createPipelineContext(),
  placeholderOffsets: new Map(),
  redactionMap: new Map(),
  sourcePlaceholders: new Set(),
  type: "anonymized",
});

const send = async (
  boundary: ReturnType<typeof createBoundary>,
  text: string,
): Promise<string> =>
  Result.unwrap(await prepareTextForThirdParty({ boundary, text }));

/**
 * Sentences that write each name in another form than the base form. What
 * stands in braces is sent as one placeholder, the words the detector takes
 * with a name included; a word of a name outside them is not found yet.
 */
const SENTENCES: Record<
  NameFormLanguage,
  {
    baseForm: string;
    names: Readonly<Record<string, readonly string[]>>;
  }
> = {
  cs: {
    baseForm: "Smlouvu podepsal ",
    names: {
      "Tomáš Vrbický": [
        "Napište {Tomáši Vrbickému}.",
        "Jednali jsme s {Tomášem Vrbickým}.",
        "Bez {Tomáše Vrbického} to nejde.",
        "Mluvil jsem s {Vrbickým}.",
      ],
      "Radek Holoubčák": [
        "Napište {Radku Holoubčákovi}.",
        "Jednali jsme s {Radkem Holoubčákem}.",
        "Žaloba {Radka Holoubčáka}.",
        "{Holoubčákova} smlouva.",
      ],
      "Ludmila Skřivánková": [
        "Napište {Ludmile Skřivánkové}.",
        "Jednali jsme s {Ludmilou Skřivánkovou}.",
        "Žádost {Ludmily Skřivánkové}.",
        "Mluvil jsem se {Skřivánkovou}.",
      ],
      "Vojtěch Ryšánek": [
        "Napište {Vojtěchu Ryšánkovi}.",
        "Jednali jsme s {Vojtěchem Ryšánkem}.",
        "Žaloba {Vojtěcha Ryšánka}.",
        "{Ryšánkův} dopis.",
      ],
      "Zdeňka Pavlíčková": [
        "Napište {Zdeňce Pavlíčkové}.",
        "Jednali jsme se {Zdeňkou Pavlíčkovou}.",
        "Podpis {Zdeňky Pavlíčkové}.",
        "Bez {Pavlíčkové}.",
      ],
      "Kamil Drtina": [
        "Napište {Kamilu Drtinovi}.",
        "Jednali jsme s {Kamilem Drtinou}.",
        "Žaloba {Kamila Drtiny}.",
        "{Drtinova} smlouva.",
      ],
    },
  },
  sk: {
    baseForm: "Zmluvu podpísal ",
    names: {
      "Juraj Hrabovčík": [
        "Napíšte {Jurajovi Hrabovčíkovi}.",
        "Rokovali sme s {Jurajom Hrabovčíkom}.",
        "Žaloba {Juraja Hrabovčíka}.",
      ],
      "Zuzana Medvecká": [
        "Napíšte {Zuzane Medveckej}.",
        "Rokovali sme so {Zuzanou Medveckou}.",
        "Žiadosť {Zuzany Medveckej}.",
      ],
      "Matúš Ondrejička": [
        "Napíšte {Matúšovi Ondrejičkovi}.",
        "Rokovali sme s {Matúšom Ondrejičkom}.",
        "Žaloba {Matúša Ondrejičku}.",
      ],
      "Katarína Šuláková": [
        "Napíšte {Kataríne Šulákovej}.",
        "Rokovali sme s {Katarínou Šulákovou}.",
        "Podpis {Kataríny Šulákovej}.",
      ],
      "Peter Bielik": [
        "Napíšte Petrovi {Bielikovi}.",
        "Rokovali sme s Petrom {Bielikom}.",
        "Žaloba {Petra Bielika}.",
      ],
    },
  },
  pl: {
    baseForm: "Umowę podpisał ",
    names: {
      "Marek Wierzbicki": [
        "Napisz do {Marka Wierzbickiego}.",
        "Rozmawialiśmy z Markiem {Wierzbickim}.",
        "Przekaż to Markowi {Wierzbickiemu}.",
      ],
      "Agnieszka Zawadzka": [
        "Napisz do {Agnieszki Zawadzkiej}.",
        "Rozmawialiśmy z {Agnieszką Zawadzką}.",
        "Podpis {Agnieszki Zawadzkiej}.",
      ],
      "Piotr Kołodziej": [
        "Napisz do {Piotra Kołodzieja}.",
        "Rozmawialiśmy z {Piotrem Kołodziejem}.",
        "Przekaż to {Piotrowi} Kołodziejowi.",
      ],
      "Ewa Szczepaniak": [
        "Napisz do {Ewy Szczepaniak}.",
        "Rozmawialiśmy z {Ewą Szczepaniak}.",
        "Przekaż to {Ewie Szczepaniak}.",
      ],
      "Tomasz Borowiec": [
        "Napisz do {Tomasza} Borowca.",
        "Rozmawialiśmy z {Tomaszem} Borowcem.",
        "Przekaż to Tomaszowi Borowcowi.",
      ],
    },
  },
  de: {
    baseForm: "Den Vertrag unterschrieb ",
    names: {
      "Hans Zimmerle": [
        "{Hans Zimmerles Klage} wurde abgewiesen.",
        "{Zimmerles} Vertrag liegt vor.",
        "{Das Schreiben} des {Hans Zimmerle}.",
      ],
      "Annegret Loibl": [
        "{Annegret Loibls Antrag} wurde bewilligt.",
        "{Loibls} Vertrag liegt vor.",
        "Schreiben Sie an {Annegret Loibl}.",
      ],
      "Friedrich Hollensteiner": [
        "{Friedrich Hollensteiners Klage} wurde abgewiesen.",
        "{Hollensteiners} Vertrag liegt vor.",
        "Schreiben Sie {Friedrich Hollensteiner}.",
      ],
      "Klaus Matthies": [
        "{Klaus Matthies’ Klage} wurde abgewiesen.",
        "{Matthies}’ Vertrag liegt vor.",
        "Schreiben Sie an {Klaus Matthies}.",
      ],
      "Ulrike Steinhauer": [
        "{Ulrike Steinhauers Antrag} wurde bewilligt.",
        "{Steinhauers} Vertrag liegt vor.",
        "Schreiben Sie an {Ulrike Steinhauer}.",
      ],
    },
  },
};

/** `text` with every placeholder written alike. */
const withoutNumbers = (text: string): string =>
  text.replaceAll(/\[[A-Z_]+_\d+\]/gu, "[]");

describe("a name known in its base form", () => {
  for (const language of NAME_FORM_LANGUAGES) {
    const { baseForm, names } = SENTENCES[language];
    for (const [name, sentences] of Object.entries(names)) {
      test(`${language}: ${name} is found in its other forms`, async () => {
        for (const marked of sentences) {
          const sentence = marked.replaceAll(/[{}]/gu, "");
          const boundary = createBoundary();
          await send(boundary, `${baseForm}${name}.`);
          const sent = await send(boundary, sentence);

          expect(withoutNumbers(sent)).toBe(
            marked.replaceAll(/\{[^}]+\}/gu, "[]"),
          );
          expect(deanonymizeFromBoundary({ boundary, text: sent })).toBe(
            sentence,
          );
        }
      });
    }
  }

  test("is one placeholder when it is written with first name and surname", async () => {
    const boundary = createBoundary();
    await send(boundary, "Smlouvu podepsal Tomáš Vrbický.");

    expect(
      await send(boundary, "Jednali jsme s Tomášem Vrbickým a s Vrbickým."),
    ).toMatch(/^Jednali jsme s \[PERSON_\d+\] a s \[PERSON_\d+\]\.$/u);
  });

  test("is found by its surname alone, in any form", async () => {
    const boundary = createBoundary();
    await send(boundary, "Smlouvu podepsal Tomáš Vrbický.");
    const text = "Vrbického zastupuje advokát, Vrbickému se doručuje.";
    const sent = await send(boundary, text);

    expect(sent).toMatch(
      /^\[PERSON_\d+\] zastupuje advokát, \[PERSON_\d+\] se doručuje\.$/u,
    );
    expect(deanonymizeFromBoundary({ boundary, text: sent })).toBe(text);
  });

  test("is one placeholder where its surname was sent alone before", async () => {
    const boundary = createBoundary();
    await send(boundary, "Smlouvu podepsal Tomáš Vrbický.");
    await send(boundary, "Mluvil jsem s Vrbickým.");

    expect(await send(boundary, "Jednali jsme s Tomášem Vrbickým.")).toMatch(
      /^Jednali jsme s \[PERSON_\d+\]\.$/u,
    );
  });

  test("keeps the placeholder of a form that is written again", async () => {
    const boundary = createBoundary();
    await send(boundary, "Smlouvu podepsal Tomáš Vrbický.");
    const sentence = "Napište Tomáši Vrbickému.";

    expect(await send(boundary, sentence)).toBe(await send(boundary, sentence));
  });

  test("is restored as each of two people is written", async () => {
    const boundary = createBoundary();
    await send(boundary, "Smlouvu podepsal Tomáš Ryšánek.");
    await send(boundary, "Smlouvu podepsal Vojtěch Ryšánek.");
    await send(boundary, "Smlouvu podepsala Ludmila Ryšánková.");
    for (const text of [
      "Dopis Tomáše Ryšánka a Vojtěcha Ryšánka dostala Ludmila Ryšánková.",
      "Ryšánkovi a Ryšánkové napište zvlášť.",
      "RYŠÁNEK Vojtěch, ryšánek Tomáš",
    ]) {
      const sent = await send(boundary, text);
      expect(sent.toLowerCase()).not.toContain("ryšán");
      expect(deanonymizeFromBoundary({ boundary, text: sent })).toBe(text);
    }
  });

  test("does not break a company's name apart", async () => {
    const boundary = createBoundary();
    await send(boundary, "Smlouvu podepsal Tomáš Vrbický.");

    expect(
      await send(boundary, "Žalovaná je společnost Vrbický Stavby s.r.o."),
    ).toMatch(/^Žalovaná je společnost \[ORGANIZATION_\d+\]\.?$/u);
    // Known from the sentence before, whether it is recognised again or not.
    expect(await send(boundary, "Vrbický Stavby s.r.o.")).toMatch(
      /^\[ORGANIZATION_\d+\]\.?$/u,
    );
  });
});

describe("the forms of a name", () => {
  const formsIn = (text: string, ...names: string[]) =>
    namePlacesIn(readingsOf(text), knownNamesOf(names)).map(({ end, start }) =>
      text.slice(start, end),
    );

  test("are found in any letter case and in decomposed text", () => {
    const text = normalizeUnicode("VRBICKÉMU, vrbickému a Vrbickému", "NFD");
    expect(formsIn(text, "Tomáš Vrbický")).toEqual(
      ["VRBICKÉMU", "vrbickému", "Vrbickému"].map((form) =>
        normalizeUnicode(form, "NFD"),
      ),
    );
  });

  test("are no part of a longer word, an address, a link or a file name", () => {
    expect(
      formsIn(
        [
          "vrbickým@harbourline.example",
          "https://harbourline.example/Vrbický",
          "harbourline.example/Vrbický",
          "smlouva_Vrbický",
          "Vrbický2",
          "Vrbickýov",
        ].join(" "),
        "Tomáš Vrbický",
      ),
    ).toEqual([]);
  });

  test("stand beside an address that begins behind them", () => {
    for (const text of [
      "Vrbický(info@harbourline.example)",
      "Vrbický,info@harbourline.example",
      "Vrbický(https://harbourline.example)",
      "@Vrbický",
      "Vrbický@",
    ]) {
      expect(formsIn(text, "Tomáš Vrbický")).toEqual(["Vrbický"]);
    }
  });

  test("are one place per name, with each of its words once", () => {
    const names = ["Tomáš Vrbický", "Tomáš Ryšánek"];
    expect(formsIn("Tomáš Vrbický\nTomáš Ryšánek", ...names)).toEqual([
      "Tomáš Vrbický",
      "Tomáš Ryšánek",
    ]);
    expect(formsIn("Vrbickému Vrbický Tomáš", ...names)).toEqual([
      "Vrbickému",
      "Vrbický Tomáš",
    ]);
    expect(formsIn("Tomáši Tomášovi Vrbickému", ...names)).toEqual([
      "Tomáši",
      "Tomášovi Vrbickému",
    ]);
  });

  test("come from a value with two words of a name", () => {
    expect(formsIn("im Hinblick", "Im Hinblick")).toEqual([]);
    expect(formsIn("den Antrag", "Den Antrag")).toEqual([]);
    expect(formsIn("den Antrag", "Antrag")).toEqual([]);
    expect(formsIn("Vrbickému", "T. Vrbický")).toEqual(["Vrbickému"]);
    expect(formsIn("Vrbickému", "Vrbický, Tomáš")).toEqual(["Vrbickému"]);
    expect(formsIn("vedoucímu", "Tomáš Vrbický, Vedoucí")).toEqual([]);
  });

  test("leave a title out, in any form", () => {
    for (const title of [
      "JUDr.",
      "Pan",
      "Pana",
      "Paní",
      "Doktor",
      "Doktora",
      "Herr",
      "Herrn",
      "Rechtsanwältin",
    ]) {
      const known = `${title} Tomáš Vrbický`;
      expect(formsIn(`${title} Vrbickému`, known)).toEqual(["Vrbickému"]);
      expect(formsIn("Vrbickému", `${title} Vrbický`)).toEqual(["Vrbickému"]);
      expect(formsIn("Vrbickému", `${title} a Vrbický`)).toEqual([]);
    }
    for (const [known, text] of [
      ["Dipl. Ing. Hans Zimmerle", "dipl ing"],
      ["Dr. Bc. Hans Zimmerle, MBA, DiS.", "dr bc mba dis"],
      ["Adv. Hans Zimmerle", "adv"],
      ["Mecenas Marek Wierzbicki", "mecenasa mecenasowi"],
      ["Advokátka Dana Vrbická", "advokátky advokátkou"],
      ["Inžinier Juraj Bielik", "inžiniera inžinierovi"],
      ["Magistra Dana Vrbická", "magistry magistře"],
      ["Doktorin Annegret Loibl", "Doktorin"],
      ["Soudce Tomáš Vrbický", "soudci soudcem"],
      ["Soudkyně Dana Vrbická", "soudkyni"],
      ["Sudca Juraj Bielik", "sudcu sudcovi"],
      ["Sudkyňa Zuzana Medvecká", "sudkyne sudkyni"],
      ["Radca Marek Wierzbicki", "radcy radcą"],
      ["Notár Juraj Bielik", "notára notárom"],
      ["Notář Tomáš Vrbický", "notáře notářem"],
      ["Notariusz Marek Wierzbicki", "notariusza"],
      ["Sędzia Marek Wierzbicki", "sędziego sędziów"],
    ] as const) {
      expect(formsIn(text, known)).toEqual([]);
    }
    expect(formsIn("Soudkovi", "Soudce Marek Soudek")).toEqual(["Soudkovi"]);
  });

  test("do not come from a title set apart from the word behind it", () => {
    for (const known of ["Notar: Antrag", "Doktor (Antrag)", "Dr., Antrag"]) {
      expect(formsIn("Antrags", known)).toEqual([]);
    }
  });

  test("come from a surname that is also a title", () => {
    expect(formsIn("Herrs", "Thomas Herr")).toEqual(["Herrs"]);
    expect(formsIn("Herrs", "J. Herr")).toEqual(["Herrs"]);
    expect(formsIn("Herrs", "Dr. J. A. Herr")).toEqual(["Herrs"]);
    expect(formsIn("Panové", "Anna Panová")).toEqual(["Panové"]);
    expect(formsIn("Panové", "JUDr. Anna Panová")).toEqual(["Panové"]);
    expect(formsIn("protokolanta", "Marek Wierzbicki Protokolant")).toEqual([]);
  });

  test("do not come from a title behind one name", () => {
    for (const title of [
      "Ph.D.",
      "Ph. D.",
      "Th.D.",
      "LL.M.",
      "LL. M.",
      "M.A.",
      "M.B.A.",
      "M.Sc.",
      "B.Sc.",
      "CSc.",
      "DrSc.",
      "MBA",
      "M.A. Ph.D.",
      "M.A., LL.M., MBA",
      "B.A. M.A.",
    ]) {
      expect(formsIn("Richters", `Richter, ${title}`)).toEqual([]);
      expect(formsIn("Richters", `Richter ${title}`)).toEqual([]);
      expect(formsIn("Richters", `Anna Richter, ${title}`)).toEqual([
        "Richters",
      ]);
    }
    expect(formsIn("Richters", "Dr. Richter")).toEqual(["Richters"]);
    expect(formsIn("Richters", "M. A. Richter")).toEqual(["Richters"]);
  });

  test("come from a name however it is written", () => {
    for (const [known, text, found] of [
      ["Sean McDonald", "s McDonaldem", "McDonaldem"],
      ["Sean McDonald", "MCDONALD", "MCDONALD"],
      ["Sean O'Connor", "Seanu O’Connorovi", "Seanu O’Connorovi"],
      ["Sean O’Connor", "O'Connorem", "O'Connorem"],
      ["Tomáš Vrbický", "d'Vrbický", "Vrbický"],
      ["TOMÁŠ VRBICKÝ", "Tomáši Vrbickému", "Tomáši Vrbickému"],
      ["Tomáš VRBICKÝ", "Vrbickému", "Vrbickému"],
      ["Karl von Habsburg", "Karls von Habsburg", "Karls von Habsburg"],
      ["Karl Von Habsburg", "Habsburgs", "Habsburgs"],
      ["Maria de la Fuente", "Maria de la Fuente", "Maria de la Fuente"],
    ] as const) {
      expect(formsIn(text, known)).toEqual([found]);
    }
    expect(formsIn("von der Leitung", "Karl von Habsburg")).toEqual([]);
    expect(formsIn("Karl der Habsburg", "Karl von Habsburg")).toEqual([
      "Karl",
      "Habsburg",
    ]);
  });
});

/** A thread's next request: it knows what the requests before it sent, and
 *  nobody but the thread names anyone. */
const nextRequest = (
  sent: readonly ReturnType<typeof createBoundary>[],
): ReturnType<typeof createBoundary> => {
  const known = new Map(sent.flatMap(({ redactionMap }) => [...redactionMap]));
  return {
    ...createBoundary(),
    anonymizeFields: async ({ fields }) =>
      await Promise.resolve(
        Result.ok({
          entityCount: 0,
          fields: [...fields],
          redactionMap: new Map<string, string>(),
        }),
      ),
    historicalRedactionMap: known,
    placeholderOffsets: new Map([["PERSON", known.size]]),
  };
};

/** Each name of the table with every word its sentences hold. */
const TABLE_PEOPLE = Object.values(SENTENCES).flatMap(({ names }) =>
  Object.entries(names).map(([name, sentences]) => ({
    name,
    words: sentences.flatMap(
      (sentence) => sentence.match(/[\p{L}\p{M}’]+/gu) ?? [],
    ),
  })),
);
const REQUESTS = 6;

describe("the forms a thread keeps", () => {
  const threadOf = ({ name, words }: (typeof TABLE_PEOPLE)[number]) => {
    const known = fc
      .tuple(
        fc.constantFrom("", "Pan ", "JUDr. ", "T. ", "Herrn "),
        fc.constantFrom(name, ...words),
      )
      .map(([title, value]) => `${title}${value}`);
    const passageOf = (writings: readonly ((text: string) => string)[]) =>
      fc
        .array(
          fc.tuple(
            fc.constantFrom(name, ...words),
            fc.constantFrom(...writings),
            fc.constantFrom(" ", "\n", ", ", "-", " von "),
          ),
          { maxLength: 12, minLength: 1 },
        )
        .map((parts) =>
          parts.map(([text, write, gap]) => write(text) + gap).join(""),
        );
    const inProse = [
      (text: string) => text,
      (text: string) => text.toLowerCase(),
      (text: string) => text.toUpperCase(),
      (text: string) => `d'${text}`,
    ];
    return fc.record({
      names: fc
        .uniqueArray(known, { maxLength: 4 })
        .map((values) => [name, ...values.filter((value) => value !== name)]),
      other: passageOf(inProse),
      prose: passageOf(inProse),
      withAddresses: passageOf([
        ...inProse,
        (text: string) => `${text}@harbourline.example`,
        (text: string) => `https://harbourline.example/${text}`,
        (text: string) => `${text}.pdf`,
      ]),
    });
  };
  const thread = fc.constantFrom(...TABLE_PEOPLE).chain(threadOf);

  /** The words a provider reads, the particle between two names aside. */
  const readableIn = (sent: string): string[] =>
    wordsIn(sent.replaceAll(/\[[A-Z_]+_\d+\]/gu, " ")).filter(
      (word) => word !== "von",
    );
  const requestOf = (names: readonly string[]) => {
    const request = createBoundary();
    for (const [index, name] of names.entries()) {
      request.redactionMap.set(`[PERSON_${index + 1}]`, name);
    }
    return request;
  };
  /** What a provider reads of `text`, sent again and again. */
  const sendRepeatedly = async (
    requests: ReturnType<typeof createBoundary>[],
    text: string,
  ): Promise<string[][]> => {
    const read: string[][] = [];
    for (let count = 0; count < REQUESTS; count += 1) {
      const request = nextRequest(requests);
      read.push(readableIn(await send(request, text)));
      requests.push(request);
    }
    return read;
  };

  test("find in prose what the names found, request after request", async () => {
    await assertProperty(
      "find in prose what the names found, request after request",
      fc.property(thread, async ({ names, other, prose }) => {
        const requests = [requestOf(names)];
        const expectedOther = readableIn(
          await send(nextRequest(requests), other),
        );
        const [first, ...later] = await sendRepeatedly(requests, prose);

        for (const read of later) {
          expect(read).toEqual(first ?? []);
        }
        expect(readableIn(await send(nextRequest(requests), other))).toEqual(
          expectedOther,
        );
      }),
    );
  });

  test("find in an address no less than the request before", async () => {
    await assertProperty(
      "find in an address no less than the request before",
      fc.property(thread, async ({ names, withAddresses }) => {
        let before = wordsIn(withAddresses);
        for (const read of await sendRepeatedly(
          [requestOf(names)],
          withAddresses,
        )) {
          const left = [...before];
          for (const word of read) {
            const index = left.indexOf(word);
            expect(index).toBeGreaterThanOrEqual(0);
            left.splice(index, 1);
          }
          before = read;
        }
      }),
    );
  });

  test("stand beside every value found as it was written", async () => {
    await assertProperty(
      "stand beside every value found as it was written",
      fc.property(
        thread,
        fc.constantFrom("person", "other"),
        ({ names, withAddresses }, type) => {
          const ranges = knownValueRangesIn(
            withAddresses,
            knownValuesOf(
              names.map((value, order) => ({
                order,
                type: order === 0 ? "person" : type,
                value,
              })),
            ),
          );
          const written = new RegExp(
            `(?<![\\p{L}\\p{N}_])(?:${names
              .toSorted((left, right) => right.length - left.length)
              .map(escapeRegExp)
              .join("|")})(?![\\p{L}\\p{N}_])`,
            "gu",
          );
          for (const { 0: value, index } of withAddresses.matchAll(written)) {
            expect(
              ranges.some(
                ({ end, start }) =>
                  start <= index && index + value.length <= end,
              ),
            ).toBe(true);
          }
        },
      ),
    );
  });

  test("are one place where a known value is a part of one word", () => {
    const known = knownValuesOf([
      { order: 0, type: "person", value: "Sean O'Connor" },
      { order: 1, type: "other", value: "O" },
    ]);
    for (const text of ["O'Connor", "Sean O'Connor"]) {
      expect(knownValueRangesIn(text, known)).toEqual([
        { end: text.length, start: 0 },
      ]);
    }
    expect(knownValueRangesIn("O", known)).toEqual([{ end: 1, start: 0 }]);
  });

  test("add no name, wherever the maps list them", async () => {
    const earlier = requestOf(["Ludmila Skřivánková"]);
    const request = nextRequest([earlier]);
    await send(request, "Napište Ludmile Skřivánkové.");

    expect([...request.redactionMap.values()]).toEqual(["Ludmile Skřivánkové"]);
    expect(await send(request, "Ludmiles")).toBe("Ludmiles");
    expect(await send(nextRequest([earlier]), "Ludmiles")).toBe("Ludmiles");
  });

  test("are found for each name a request learns on its way", async () => {
    const request = nextRequest([requestOf(["Tomáš Vrbický"])]);
    const asked = "Mluvil jsem s Vrbickým a Ryšánkem.";

    expect(withoutNumbers(await send(request, asked))).toBe(
      "Mluvil jsem s [] a Ryšánkem.",
    );
    request.redactionMap.set("[PERSON_9]", "Vojtěch Ryšánek");
    expect(withoutNumbers(await send(request, asked))).toBe(
      "Mluvil jsem s [] a [].",
    );
  });

  test("belong to a person whatever else the value was called", async () => {
    const asOrganization = createBoundary();
    asOrganization.redactionMap.set("[ORGANIZATION_1]", "Tomáš Vrbický");
    const asPerson = createBoundary();
    asPerson.redactionMap.set("[PERSON_1]", "Tomáš Vrbický");

    const asked = "Mluvil jsem s Vrbickým.";
    expect(await send(nextRequest([asOrganization]), asked)).toBe(asked);
    for (const requests of [
      [asOrganization, asPerson],
      [asPerson, asOrganization],
    ]) {
      expect(withoutNumbers(await send(nextRequest(requests), asked))).toBe(
        "Mluvil jsem s [].",
      );
    }
  });
});

test("200 known names are found in 300 pages within the CPU budget", () => {
  const pick = (index: number) =>
    Object.keys(SENTENCES[NAME_FORM_LANGUAGES[index % 4] ?? "cs"].names);
  const consonants = "bcdfghjklmnprstvz";
  const letter = (index: number) =>
    consonants.at(index % consonants.length) ?? "b";
  const names = Array.from({ length: 200 }, (_, index) => {
    const [name = ""] = pick(index);
    const [first = "", surname = ""] = name.split(" ");
    return `${first} ${letter(index).toUpperCase()}a${letter(index * 7)}e${letter(index * 3 + Math.floor(index / 17))}${surname.slice(2)}`;
  });
  const words = Array.from({ length: 135_000 }, (_, index) =>
    index % 97 === 0
      ? (names[index % 200] ?? "")
      : `${letter(index)}o${letter(index * 5 + Math.floor(index / 17))}u${letter(Math.floor(index / 289))}ého`,
  );
  const text = words.join(" ");

  const started = process.cpuUsage();
  const found = namePlacesIn(readingsOf(text), knownNamesOf(names));
  const { system, user } = process.cpuUsage(started);

  expect(found.length).toBeGreaterThan(1000);
  // About a tenth of this on a laptop.
  expect((system + user) / 1000).toBeLessThan(1500);
});

test("text without spaces takes no longer than text with them", () => {
  const known = knownNamesOf(["Tomáš Vrbický"]);
  for (const part of ["a", "a.", "a-", "Vrbický."]) {
    const text = part.repeat(200_000);
    const started = process.cpuUsage();
    namePlacesIn(readingsOf(text), known);
    const { system, user } = process.cpuUsage(started);
    expect((system + user) / 1000).toBeLessThan(1500);
  }
});

const FIXTURES = ["adapters", "parsers"].map((owner) =>
  path.join(import.meta.dir, `../case-law/ingestion/${owner}/__fixtures__`),
);
const MAX_SOURCE_CHARS = 100_000;
const MAX_SOURCES = 25;

/** The first characters of an XML document in base64. */
const ENCODED_XML = "PD94bWwg";

/** The passages of a publisher's response, those of the records and documents
 *  it carries as text included; addresses and codes are none. */
const passagesIn = (value: unknown): string[] => {
  if (typeof value === "string") {
    if (value.startsWith(ENCODED_XML)) {
      return [Buffer.from(value, "base64").toString("utf-8")];
    }
    if (value.startsWith("{")) {
      return passagesIn(JSON.parse(value));
    }
    return value.length > 120 && value.includes(" ") ? [value] : [];
  }
  if (Array.isArray(value)) {
    return value.flatMap(passagesIn);
  }
  return isRecord(value) ? Object.values(value).flatMap(passagesIn) : [];
};

/** A page without what its publisher marks as no part of its content, such as a
 *  consent dialog. */
const contentOf = (page: string): string =>
  new HTMLRewriter()
    .on("[data-nosnippet]", {
      element: (element) => {
        element.remove();
      },
    })
    .transform(page);

/** The text of the publisher pages kept for a language's courts. */
const corpusOf = (prefix: string): string[] =>
  FIXTURES.flatMap((directory) =>
    readdirSync(directory)
      .filter(
        (name) =>
          name.startsWith(prefix) &&
          /\.(?:html|json|xml)(?:\.gz)?$/u.test(name) &&
          !name.includes("provenance"),
      )
      .toSorted()
      .slice(0, MAX_SOURCES)
      .map((name) => {
        const bytes = readFileSync(path.join(directory, name));
        const source = (
          name.endsWith(".gz") ? Buffer.from(Bun.gunzipSync(bytes)) : bytes
        ).toString("utf-8");
        const text = name.includes(".json")
          ? passagesIn(JSON.parse(source)).join("\n")
          : contentOf(source);
        return text
          .slice(0, MAX_SOURCE_CHARS)
          .replaceAll(/<(?<tag>script|style)[\s\S]*?<\/\k<tag>>/giu, " ")
          .replaceAll(/<[^>]+>/gu, " ")
          .replaceAll(/&(?:nbsp|#160);/gu, " ");
      }),
  );

/** What the detector alone finds in `text`, and the text it leaves. */
const detect = async (text: string) => {
  const boundary = createBoundary();
  const { fields, redactionMap } = Result.unwrap(
    await anonymizeTextFields({
      catalogs: {
        excludedCanonicals: [],
        gazetteerEntries: [],
        type: "preloaded",
      },
      context: boundary.pipelineContext,
      fields: [text],
      organizationId: boundary.organizationId,
      workspaceId: boundary.anonymizationScopeId,
    }),
  );
  return {
    left: fields.join("").split(/\[[A-Z][A-Z0-9_]*\]/u),
    people: [...redactionMap].flatMap(([placeholder, original]) =>
      placeholder.startsWith("[PERSON_") ? [original] : [],
    ),
    values: [...redactionMap.values()].filter((value) =>
      /[\p{L}\p{N}]/u.test(value),
    ),
  };
};

const detections = new Map<string, ReturnType<typeof detect>>();

/** `detect`, once for each text. */
const detectedIn = async (text: string): ReturnType<typeof detect> => {
  const known = detections.get(text);
  if (known !== undefined) {
    return await known;
  }
  const detection = detect(text);
  detections.set(text, detection);
  return await detection;
};

type Search = {
  /** What the detector found that the search starts from. */
  from: "people" | "values";
  rangesIn: (text: string, found: readonly string[]) => TextRange[];
};

const FORMS: Search = {
  from: "people",
  rangesIn: (text, people) =>
    namePlacesIn(readingsOf(text), knownNamesOf(people)),
};

const SPELLINGS: Search = {
  from: "values",
  rangesIn: (text, values) => {
    const spellings = valueSpellingsOf(values);
    return spellings === undefined
      ? []
      : spelledRangesIn(readingsOf(text), spellings);
  },
};

const wordsIn = (text: string): string[] => text.match(/\p{L}+/gu) ?? [];

/** The words `search` takes in `texts` that the detector left, and how many
 *  values it started from. */
const addedWords = async (texts: readonly string[], search: Search) => {
  const added: string[] = [];
  let detected = 0;
  for (const text of texts) {
    // await-in-loop: each text is a thread of its own.
    const { left, [search.from]: found } = await detectedIn(text);
    const written = new Set(found);
    detected += found.length;
    for (const segment of left) {
      for (const { end, start } of search.rangesIn(segment, found)) {
        const place = segment.slice(start, end);
        if (!written.has(place)) {
          added.push(...wordsIn(place));
        }
      }
    }
  }
  return { added, detected };
};

/**
 * How many words of real text the forms may take beyond what the detector
 * takes, per 1,000: all of them, people's names included, and the ordinary
 * ones, which the texts also write in small letters. German writes every noun
 * with a capital, so there `all` is the ceiling that guards nouns. Lower a
 * ceiling when its count drops. `people` is the least the detector finds in the
 * texts: without names there is nothing to count.
 */
const ADDED_WORD_CEILINGS = {
  cs: { all: 0.5, ordinary: 0.15, people: 120, prefix: "cz-" },
  sk: { all: 0.8, ordinary: 0.45, people: 70, prefix: "sk-" },
  pl: { all: 2.7, ordinary: 2.4, people: 280, prefix: "pl-" },
  de: { all: 1.3, ordinary: 0.3, people: 190, prefix: "at-" },
} as const satisfies Record<
  NameFormLanguage,
  { all: number; ordinary: number; people: number; prefix: string }
>;

const measure = async (texts: readonly string[], search: Search) => {
  const words = texts.flatMap(wordsIn);
  const vocabulary = new Set(words);
  const { added, detected } = await addedWords(texts, search);
  const ordinary = added.filter((word) => vocabulary.has(word.toLowerCase()));
  const perThousand = (count: number) => (count / words.length) * 1000;
  return {
    all: perThousand(added.length),
    detected,
    ordinary: perThousand(ordinary.length),
    words: words.length,
  };
};

describe("the forms of the names in a publisher's text", () => {
  for (const language of NAME_FORM_LANGUAGES) {
    const { all, ordinary, people, prefix } = ADDED_WORD_CEILINGS[language];
    test(`${language}: take few words the detector leaves`, async () => {
      const measured = await measure(corpusOf(prefix), FORMS);

      expect(measured.words).toBeGreaterThan(15_000);
      expect(measured.detected).toBeGreaterThan(people);
      expect(measured.all).toBeLessThan(all);
      expect(measured.ordinary).toBeLessThan(ordinary);
    });

    test(`${language}: are counted where a search takes too many`, async () => {
      const measured = await measure(corpusOf(prefix), {
        from: "people",
        rangesIn: (text) =>
          [...text.matchAll(/\p{Lu}\p{L}+/gu)].map(({ 0: word, index }) => ({
            end: index + word.length,
            start: index,
          })),
      });

      expect(measured.all).toBeGreaterThan(all);
      expect(measured.ordinary).toBeGreaterThan(ordinary);
    });
  }
});

/** The same for the values of every kind, found in another spelling. `values`
 *  is the least the detector finds in the texts. */
const SPELLED_WORD_CEILINGS = {
  cs: { all: 0.1, ordinary: 0.05, values: 2000 },
  sk: { all: 1.3, ordinary: 1, values: 850 },
  pl: { all: 0.25, ordinary: 0.2, values: 2200 },
  de: { all: 0.1, ordinary: 0.1, values: 850 },
} as const satisfies Record<
  NameFormLanguage,
  { all: number; ordinary: number; values: number }
>;

describe("the spellings of the values in a publisher's text", () => {
  for (const language of NAME_FORM_LANGUAGES) {
    const { all, ordinary, values } = SPELLED_WORD_CEILINGS[language];
    const { prefix } = ADDED_WORD_CEILINGS[language];
    test(`${language}: take few words the detector leaves`, async () => {
      const measured = await measure(corpusOf(prefix), SPELLINGS);

      expect(measured.detected).toBeGreaterThan(values);
      expect(measured.all).toBeLessThan(all);
      expect(measured.ordinary).toBeLessThan(ordinary);
    });

    test(`${language}: are counted where small letters start any value`, async () => {
      const measured = await measure(corpusOf(prefix), {
        from: "values",
        rangesIn: (text, found) => {
          const spellings = valueSpellingsOf(found);
          return spellings === undefined
            ? []
            : spelledRangesIn(readingsOf(text), {
                ...spellings,
                readSmall: spellings.read,
              });
        },
      });
      expect(measured.all).toBeGreaterThan(all);
      expect(measured.ordinary).toBeGreaterThan(ordinary);
    });
  }
});

test("the ids an answer cites memories by reach the model whole", async () => {
  const ids = Array.from({ length: 200 }, (_unused, index) => {
    const hex = sha256Hex(`memory-${index}`);
    return toSafeId<"aiMemory">(
      `01a0df7d-${hex.slice(0, 4)}-7${hex.slice(4, 7)}-8${hex.slice(7, 10)}-${hex.slice(10, 22)}`,
    );
  });
  const damaged: string[] = [];
  for (let start = 0; start < ids.length; start += 40) {
    const batch = ids.slice(start, start + 40);
    const { block } = renderMemoryBlock({
      contextMatterIds: [],
      hydrateRefs: (text) => text,
      rows: batch.map((id) => ({
        id,
        content: "Short memos",
        kind: "preference" as const,
        pinned: false,
        scope: "user" as const,
        sourceDataWorkspaceIds: [],
        workspaceId: null,
      })),
    });
    const sent = await send(createBoundary(), block);
    damaged.push(...batch.filter((id) => !sent.includes(`(id: ${id})`)));
  }
  expect(damaged).toEqual([]);
});

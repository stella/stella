import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  createNativePipelineFromConfig,
  createPipelineContext,
  loadNativeAnonymizeBinding,
} from "@stll/anonymize";
import { DEFAULT_CHAT_ANON_ENTITY_LABELS } from "@stll/anonymize-chat";
import {
  createListedTermFinder,
  listedTermSurfaces,
} from "@stll/anonymize-chat/listed-terms";
import {
  findFileAnonymizationMatches,
  prepareFileAnonymizationText,
} from "@stll/anonymize-chat/normalization";
import {
  assertProperty,
  propertySeed,
  propertyTestTimeout,
} from "@stll/property-testing";
import { foldSearchMatchText } from "@stll/text-normalize";

import { toSafeId } from "@/api/lib/branded-types";
import { anonymizeTextFields } from "@/api/mcp/anonymization";

import { documentMaskMatches } from "./document-mask-matches";

const term = (
  canonical: string,
  label = "organization",
  variants: string[] = [],
) => ({ canonical, label, variants });

const surfaces = async (text: string, terms: ReturnType<typeof term>[]) =>
  (await documentMaskMatches(text, terms)).map(({ surface }) => surface);

/** The text with every occurrence of every match blacked out, as the export places them. */
const blackedOut = async (text: string, terms: ReturnType<typeof term>[]) => {
  const prepared = prepareFileAnonymizationText(text);
  const characters = Array.from({ length: text.length }, (_, index) =>
    text.charAt(index),
  );
  for (const surface of await surfaces(text, terms)) {
    for (const { start, end } of findFileAnonymizationMatches(
      prepared,
      surface,
    )) {
      characters.fill("█", start, end);
    }
  }
  return characters.join("");
};

const SPELLED_TERMS = [
  term("North Pier Holdings", "organization", [
    "North Pier Ltd",
    "North Pier Group",
  ]),
  term("South Quay"),
];

test("alias matches return only the spellings present in the document", async () => {
  expect(
    await documentMaskMatches(
      "😀 NORTH PIER\nLtd and North Pier Ltd and North Pier Ltd",
      SPELLED_TERMS,
    ),
  ).toEqual([
    { surface: "NORTH PIER\nLtd", label: "organization" },
    { surface: "North Pier Ltd", label: "organization" },
  ]);
  expect(await documentMaskMatches("Unrelated text", SPELLED_TERMS)).toEqual(
    [],
  );
});

test("a term with a label outside the detected kinds is matched in all its forms", async () => {
  expect(
    await blackedOut("Dopis pro Severní molo a o Severním molu.", [
      term("Severní molo", "miscellaneous"),
    ]),
  ).not.toMatch(/Severní|mol/u);
});

test("an inflected match carries the stored label of its own term", async () => {
  expect(
    await documentMaskMatches("Bez Severního mola a bez Modré zahrady.", [
      term("Severní molo", "miscellaneous"),
      term("Modrá zahrada", "client"),
    ]),
  ).toEqual([
    { surface: "Severního mola", label: "miscellaneous" },
    { surface: "Modré zahrady", label: "client" },
  ]);
});

/** Names whose words begin alike, each with a declined form of its own. */
const DECLINED = [
  { canonical: "Modrá budova", form: "Modré budovy" },
  { canonical: "Modrá zahrada", form: "Modré zahrady" },
  { canonical: "Petr Konvalinka", form: "Petra Konvalinky" },
  { canonical: "Petr Konopásek", form: "Petra Konopáska" },
  { canonical: "Jan Hlaváč", form: "Janu Hlaváčovi" },
  { canonical: "Jana Hlaváčová", form: "Janě Hlaváčové" },
  { canonical: "Severní molo", form: "Severního mola" },
  { canonical: "Severní most", form: "Severního mostu" },
] as const;

test("a declined form takes the label of its own term, whatever else is listed", async () => {
  await assertProperty(
    "a declined form takes the label of its own term, whatever else is listed",
    fc.asyncProperty(
      fc.shuffledSubarray([...DECLINED], { minLength: 2 }),
      fc.constantFrom("person", "organization", "client"),
      async (listed, kind) => {
        const mentions = listed.map(({ canonical, form }, index) => ({
          form,
          named: term(canonical, index === 0 ? kind : `kind ${index}`),
        }));
        const matches = await documentMaskMatches(
          `Bez ${mentions.map(({ form }) => form).join(", bez ")}.`,
          mentions.map(({ named }) => named),
        );
        for (const { form, named } of mentions) {
          expect(matches).toContainEqual({ surface: form, label: named.label });
        }
      },
    ),
    { numRuns: 40, seed: propertySeed() },
  );
});

/** People with names that begin alike, and the genitive of each. */
const PEOPLE = [
  { name: ["Jan", "Novotný"], genitive: ["Jana", "Novotného"] },
  { name: ["Petr", "Novotný"], genitive: ["Petra", "Novotného"] },
  { name: ["Jana", "Novotná"], genitive: ["Jany", "Novotné"] },
  { name: ["Petr", "Hlaváč"], genitive: ["Petra", "Hlaváče"] },
  { name: ["Petra", "Hlaváčová"], genitive: ["Petry", "Hlaváčové"] },
  { name: ["Anna Marie", "Svobodová"], genitive: ["Anny Marie", "Svobodové"] },
] as const satisfies {
  name: readonly [string, string];
  genitive: readonly [string, string];
}[];

/** The word orders and separators a person's name is found in. */
const NAME_ORDERS = [
  ([given, surname]: readonly [string, string]) => `${given} ${surname}`,
  ([given, surname]: readonly [string, string]) => `${surname} ${given}`,
  ([given, surname]: readonly [string, string]) => `${surname}, ${given}`,
  ([given, surname]: readonly [string, string]) => `${surname},\n${given}`,
] as const;

/** Mentions a name need not be found in: whatever is found there names a listed term. */
const PARTIAL_NAMES = [
  ([given, surname]: readonly [string, string]) =>
    `${given.charAt(0)}. ${surname}`,
  ([given, surname]: readonly [string, string]) =>
    `${surname}, ${given.charAt(0)}.`,
  ([, surname]: readonly [string, string]) => `pan ${surname}`,
  ([given, surname]: readonly [string, string]) => `${surname} Ing. ${given}`,
  ([given, surname]: readonly [string, string]) => `${given}ek ${surname}`,
] as const;

const OTHER_LABELS = [
  ...DEFAULT_CHAT_ANON_ENTITY_LABELS.filter((label) => label !== "person"),
  "miscellaneous",
  "client",
];

const personArb = fc.record({
  declension: fc.constantFrom("name", "genitive"),
  spell: fc.constantFrom(...NAME_ORDERS),
  casing: fc.constantFrom(
    (text: string) => text,
    (text: string) => text.toUpperCase(),
    (text: string) => text.toLowerCase(),
  ),
  title: fc.constantFrom("", "Ing. ", "JUDr. "),
  degree: fc.constantFrom("", ", Ph.D.", ", jednatel"),
  partial: fc.constantFrom(...PARTIAL_NAMES),
});

test(
  "a name in any order carries the stored label of its own term",
  async () => {
    await assertProperty(
      "a name in any order carries the stored label of its own term",
      fc.asyncProperty(
        fc.shuffledSubarray([...PEOPLE], { minLength: 1 }),
        fc.array(personArb, {
          minLength: PEOPLE.length,
          maxLength: PEOPLE.length,
        }),
        fc.constantFrom(...OTHER_LABELS),
        async (people, spellings, otherLabel) => {
          const mentions = people.map((person, index) => {
            const spelling =
              spellings[index] ?? panic("A person has no spelling");
            const { casing, declension, degree, partial, spell, title } =
              spelling;
            const surface = casing(spell(person[declension]));
            return {
              surface,
              text: `${title}${surface}${degree}; ${partial(person.name)}`,
              // The kind is `person` with any padding, so each label is one term's.
              named: term(person.name.join(" "), `${" ".repeat(index)}person`),
            };
          });
          const other = {
            surface: "Severního mola",
            named: term("Severní molo", otherLabel),
          };
          const terms = [other.named, ...mentions.map(({ named }) => named)];

          const matches = await documentMaskMatches(
            `Bez ${other.surface}: ${mentions.map(({ text }) => text).join("; ")}.`,
            terms,
          );

          for (const { surface, named } of [other, ...mentions]) {
            expect(matches).toContainEqual({ surface, label: named.label });
          }
          for (const { surface, label } of matches) {
            const { canonical } =
              terms.find((listed) => listed.label === label) ??
              panic("A match names no listed term", { label });
            const listedWords = foldSearchMatchText(canonical).split(" ");
            expect(
              foldSearchMatchText(surface)
                .split(/[^\p{L}]+/u)
                .some((word) =>
                  listedWords.some(
                    (listed) => listed.slice(0, 3) === word.slice(0, 3),
                  ),
                ),
            ).toBe(true);
          }
        },
      ),
      { numRuns: 60, seed: propertySeed() },
    );
  },
  propertyTestTimeout(60_000),
);

test("a match under any label the engine gives it names a listed term", async () => {
  const people = PEOPLE.filter(({ name }) => name[1] !== "Hlaváčová");
  let engineLabel = "";
  const findPassages = createListedTermFinder({
    getBinding: loadNativeAnonymizeBinding,
    createPipelineContext,
    createNativePipelineFromConfig: async (
      options: Parameters<typeof createNativePipelineFromConfig>[0],
    ) => {
      const pipeline = await createNativePipelineFromConfig(options);
      return {
        redactText: (text: string) => {
          const { redaction, resolvedEntities } = pipeline.redactText(text);
          return {
            redaction,
            resolvedEntities: resolvedEntities.map((entity) => ({
              ...entity,
              label: engineLabel,
            })),
          };
        },
      };
    },
  });
  const terms = people.map(({ name }, index) =>
    term(name.join(" "), `${" ".repeat(index)}person`),
  );

  await assertProperty(
    "a match under any label the engine gives it names a listed term",
    fc.asyncProperty(
      fc.oneof(
        fc.constantFrom(...DEFAULT_CHAT_ANON_ENTITY_LABELS),
        fc.string({ maxLength: 16 }),
      ),
      fc.nat({ max: people.length - 1 }),
      fc.constantFrom(...NAME_ORDERS),
      async (label, index, spell) => {
        engineLabel = label;
        const surface = spell(
          people[index]?.name ?? panic("A person has no name"),
        );
        const text = `Podpis: ${surface}, jednatel.`;
        expect(
          listedTermSurfaces(text, await findPassages({ terms, text })),
        ).toEqual([{ surface, label: `${" ".repeat(index)}person` }]);
      },
    ),
    { numRuns: 60, seed: propertySeed() },
  );
});

describe("forms of a listed name", () => {
  const LISTED = [
    term("Jan Novotný", "person"),
    term("Božena Křížová", "person"),
    term("Ľubomír Kováč", "person"),
    term("Modrá záhrada"),
    term("Klaus Müller", "person"),
    term("Nordkai"),
    term("Hafenkontor GmbH"),
  ];

  test.each([
    ["Smlouva s ", "Janem Novotným", "."],
    ["Dopis ", "Boženě Křížové", "."],
    ["Zmluva s ", "Ľubomírom Kováčom", "."],
    ["V ", "Modrej záhrade", "."],
    ["Der Antrag ", "Klaus Müllers", "."],
    ["des ", "Hafenkontors GmbH", ""],
    ["Smlouva s ", "Janem\nNovotným", "."],
    ["", "JANA NOVOTNÉHO", ""],
  ])("%j%j%j hides the name and nothing else", async (lead, name, rest) => {
    expect(await blackedOut(`${lead}${name}${rest}`, LISTED)).toBe(
      `${lead}${"█".repeat(name.length)}${rest}`,
    );
  });

  test.each(["klaus müllers", "nordkais", "hafenkontors gmbh"])(
    "the lower-case genitive %j is an inflection",
    async (genitive) => {
      expect(await blackedOut(`akte ${genitive} liegt vor`, LISTED)).toBe(
        `akte ${"█".repeat(genitive.length)} liegt vor`,
      );
    },
  );
});

describe("words one typo away from a listed term", () => {
  const LISTED = [term("Contract"), term("Harbor"), term("Partner")];

  test.each(["contact", "contrast", "arbor", "parter"])(
    "the ordinary word %j stays readable",
    async (word) => {
      const text = `A line with ${word} in it.`;
      expect(await blackedOut(text, LISTED)).toBe(text);
    },
  );

  test.each([
    "Contact the office.",
    "The office is closed. Contact the clerk.",
    "The office is closed!\n„Contact the clerk.“",
    "(The office is closed.) Contact the clerk.",
  ])("the capital of a sentence is no name in %j", async (text) => {
    expect(await blackedOut(text, LISTED)).toBe(text);
  });

  test.each([
    ["", "Contract", " is signed."],
    ["The office is closed. ", "Contracts", " are signed."],
    ["", "CONTRAKT", " is signed."],
    ["", "Contrast", " it with the annex."],
    ["They met Ing. ", "Harbur", " there."],
    ["They met J. ", "Harbur", " there."],
    ["Clause 5. ", "Harbur", " pays."],
    ["The clerk of the court\n", "Harbur", " pays."],
  ])("%j%j%j hides the term", async (lead, name, rest) => {
    expect(await blackedOut(`${lead}${name}${rest}`, LISTED)).toBe(
      `${lead}${"█".repeat(name.length)}${rest}`,
    );
  });

  test.each([
    [term("Novotný", "person"), "Novotní", " podali odvolání."],
    [term("Severní molo"), "Severní molu", " byla opravena."],
    [term("Severní molo"), "Severnímolo", " bylo opraveno."],
  ])("%j is hidden in %j%j", async (listed, name, rest) => {
    expect(await blackedOut(`${name}${rest}`, [listed])).toBe(
      `${"█".repeat(name.length)}${rest}`,
    );
  });

  test("a whole name one typo away is blacked out where a sentence starts", async () => {
    expect(
      await blackedOut("Jan Novotmý přišel.", [term("Jan Novotný", "person")]),
    ).toBe("███████████ přišel.");
  });

  test.each(["Contrakt", "CONTRAKT", "Harbur"])(
    "%j is written like a name and is blacked out",
    async (word) => {
      expect(await blackedOut(`A line with ${word} in it.`, LISTED)).toBe(
        `A line with ${"█".repeat(word.length)} in it.`,
      );
    },
  );
});

/** Names of one word and of several, with declined forms. */
const DECLINED_NAMES = [
  {
    listed: term("Novotný", "person"),
    forms: ["Novotní", "Novotného", "Novotnému", "Novotným", "Novotném"],
  },
  { listed: term("Veselý", "person"), forms: ["Veselí", "Veselého"] },
  { listed: term("Pokorný", "person"), forms: ["Pokorní", "Pokorném"] },
  { listed: term("Loděnice"), forms: ["Loděnici", "Loděnicí", "Loděnic"] },
  { listed: term("Kladno", "address"), forms: ["Kladně", "Kladna", "Kladnem"] },
  {
    listed: term("Severní molo"),
    forms: ["Severní molu", "Severní moly", "Severního mola", "Severním molem"],
  },
  { listed: term("Kováč", "person"), forms: ["Kováčovi", "Kováčom"] },
  {
    listed: term("Horváthová", "person"),
    forms: ["Horváthovej", "Horváthovou"],
  },
  { listed: term("Modrá záhrada"), forms: ["Modrej záhrade", "Modrú záhradu"] },
  { listed: term("Hafenkontor"), forms: ["Hafenkontors", "Hafenkontoren"] },
  { listed: term("Neue Werft"), forms: ["Neuen Werft", "Neuer Werft"] },
  { listed: term("Schneider", "person"), forms: ["Schneiders", "Schneidern"] },
];

test("a declined name is blacked out where a sentence starts as in its middle", async () => {
  const terms = DECLINED_NAMES.map(({ listed }) => listed);
  await assertProperty(
    "a declined name is blacked out where a sentence starts as in its middle",
    fc.asyncProperty(
      fc
        .constantFrom(...DECLINED_NAMES)
        .chain(({ forms }) => fc.constantFrom(...forms)),
      fc.constantFrom("", "Dopis skončil. ", "Endet es hier?\n", "Konec! „"),
      fc.constantFrom(" 7. 5. 2024", ", viz § 5", " (1)"),
      async (form, before, after) => {
        const hidden = "█".repeat(form.length);
        for (const lead of [before, `${before}Dopis pro `]) {
          expect(await blackedOut(`${lead}${form}${after}`, terms)).toBe(
            `${lead}${hidden}${after}`,
          );
        }
      },
    ),
    { numRuns: 100, seed: propertySeed() },
  );
});

/** Listed names with forms chat hides; `typo` is one only the typo rule finds. */
const NAMES = [
  {
    listed: term("Jan Novotný", "person"),
    forms: [
      "Jan Novotný",
      "Janem Novotným",
      "Janu Novotnému",
      "jana novotného",
    ],
    typo: "Jan Novotmý",
  },
  {
    listed: term("Zuzana Horváthová", "person"),
    forms: ["Zuzany Horváthovej", "zuzanou horváthovou", "ZUZANA HORVATHOVA"],
    typo: "Zuzana Horvathivá",
  },
  {
    listed: term("Hafenkontor"),
    forms: ["Hafenkontors", "hafenkontors", "HAFENKONTOR"],
    typo: "Hafenkomtor",
  },
  {
    listed: term("Severní molo", "miscellaneous"),
    forms: ["Severního mola", "severním molem", "SEVERNÍ MOLO"],
    typo: "Severní milo",
  },
];

const CASES = {
  asWritten: (text: string) => text,
  upper: (text: string) => text.toUpperCase(),
  lower: (text: string) => text.toLowerCase(),
} as const;

const mentionArb = fc.constantFrom(...NAMES).chain(({ forms, typo }) =>
  fc.oneof(
    fc.constantFrom(...forms).map((text) => ({ text, typoOnly: false })),
    fc
      .constantFrom(...Object.values(CASES))
      .map((spell) => ({ text: spell(typo), typoOnly: true })),
  ),
);

const documentArb = fc.array(
  fc.record({
    mention: mentionArb,
    lead: fc.constantFrom(
      "viz",
      "der Vertrag mit",
      "dopis pro",
      "§ 5",
      "Konec dopisu.",
    ),
    gap: fc.constantFrom(" ", "\n", ", ", " 😀 "),
  }),
  { minLength: 1, maxLength: 6 },
);

const PROPERTY = "every listed match chat hides is blacked out in the document";

test(
  PROPERTY,
  async () => {
    const terms = NAMES.map(({ listed }) => listed);
    let compared = 0;
    await assertProperty(
      PROPERTY,
      fc.asyncProperty(documentArb, async (parts) => {
        const text = parts
          .map(({ lead, mention, gap }) => `${lead} ${mention.text}.${gap}`)
          .join("");
        const chat = (
          await anonymizeTextFields({
            catalogs: {
              type: "preloaded",
              excludedCanonicals: [],
              gazetteerEntries: terms.map((listed) => ({
                ...listed,
                variants: [...listed.variants],
                id: listed.canonical,
                workspaceId: "document-mask",
                createdAt: 0,
                source: "manual" as const,
              })),
            },
            fields: [text],
            organizationId: toSafeId<"organization">("org_document_mask"),
            workspaceId: "document-mask",
          })
        ).unwrap();
        const inChat = chat.fields.at(0) ?? panic("one field in, one out");
        const inDocument = await blackedOut(text, terms);
        for (const { lead, mention } of parts) {
          // The one exception: a single word only the typo rule relates to a
          // term, in lower case but for the capital a sentence gives it.
          const written = lead.endsWith(".")
            ? mention.text.slice(1)
            : mention.text;
          const readable =
            mention.typoOnly &&
            !mention.text.includes(" ") &&
            written === written.toLowerCase();
          if (readable || inChat.includes(mention.text)) {
            continue;
          }
          compared += 1;
          expect(inDocument).not.toContain(mention.text);
        }
      }),
    );
    expect(compared).toBeGreaterThan(0);
  },
  propertyTestTimeout(60_000),
);

import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import {
  findFileAnonymizationMatches,
  prepareFileAnonymizationText,
} from "@stll/anonymize-chat/normalization";
import {
  assertProperty,
  propertySeed,
  propertyTestTimeout,
} from "@stll/property-testing";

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
    "declined-form-label",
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

  test.each(["Contrakt", "CONTRAKT", "Harbur"])(
    "%j is written like a name and is blacked out",
    async (word) => {
      expect(await blackedOut(`A line with ${word} in it.`, LISTED)).toBe(
        `A line with ${"█".repeat(word.length)} in it.`,
      );
    },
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
    lead: fc.constantFrom("viz", "der Vertrag mit", "dopis pro", "§ 5"),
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
        for (const { mention } of parts) {
          // The one exception: lower case that only the typo rule relates to a term.
          const readable =
            mention.typoOnly && mention.text === mention.text.toLowerCase();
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

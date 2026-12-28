import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { LOCALES, parseGlossary } from "./glossary-gen";
import { isPlainRecord } from "./i18n-check";
import {
  buildForbiddenRules,
  findBareErrors,
  findDroppedExactSelectors,
  findDroppedPlurals,
  findForbiddenGuidance,
  findForbiddenTerms,
  findIcuError,
  findInternalIdArguments,
  findMissingPluralCategories,
  findPlaceholderMismatch,
  findUnusablePluralCategories,
  fixStellaPrepositions,
  hasAsciiEllipsis,
  hasBareUngrammaticalStella,
  hasCapitalizedStella,
  hasEmDash,
  hasFirstPersonAppVoice,
  hasInflectedStella,
  hasRegisterDrift,
  isBareErrorMessage,
  isSuppressed,
  lowercaseStella,
} from "./i18n-lint";
import type { LintBaseline } from "./i18n-lint";

describe("findPlaceholderMismatch", () => {
  test("returns null when the variable sets match (order is irrelevant)", () => {
    expect(
      findPlaceholderMismatch("Hi {name}, {count}", "{count} – {name}"),
    ).toBeNull();
  });

  test("flags a dropped variable", () => {
    expect(findPlaceholderMismatch("Sent to {email}", "Odesláno")).toEqual({
      missing: ["email"],
      extra: [],
    });
  });

  test("flags a renamed variable as both missing and extra", () => {
    expect(findPlaceholderMismatch("{a}", "{b}")).toEqual({
      missing: ["a"],
      extra: ["b"],
    });
  });

  test("tracks rich-text tag names (t.rich), not just their children", () => {
    expect(
      findPlaceholderMismatch("<terms>Terms</terms>", "<link>Podmínky</link>"),
    ).toEqual({
      missing: ["<terms>"],
      extra: ["<link>"],
    });
  });

  test("counts the plural argument, not the # placeholder", () => {
    expect(
      findPlaceholderMismatch(
        "{count, plural, one {# item} other {# items}}",
        "{count, plural, one {# položka} few {# položky} other {# položek}}",
      ),
    ).toBeNull();
  });
});

describe("stella wordmark casing", () => {
  const capital = (rest: string) => ["S", rest].join("tella");

  test.each([
    [capital(" reviews the document"), "stella reviews the document"],
    [`Ready. ${capital(" reviews it")}`, "Ready. stella reviews it"],
    [`Ask ${capital(" to review it")}`, "Ask stella to review it"],
    [
      `Nurodykite ${capital("i, ko ieškoti")}`,
      "Nurodykite stellai, ko ieškoti",
    ],
  ])("is lowercase in every position: %s", (value, expected) => {
    expect(hasCapitalizedStella(value)).toBe(true);
    expect(lowercaseStella(value)).toBe(expected);
    expect(hasCapitalizedStella(expected)).toBe(false);
  });

  test("a placeholder that holds the word keeps its name", () => {
    expect(hasCapitalizedStella(`{open${capital("")}}`)).toBe(false);
  });
});

describe("em dash in catalogue copy", () => {
  test("rejects the em dash and allows other punctuation and ranges", () => {
    expect(hasEmDash("Saved \u2014 just now")).toBe(true);
    expect(hasEmDash("Uloženo \u2014 právě teď")).toBe(true);
    expect(hasEmDash("Saved: just now")).toBe(false);
    expect(hasEmDash("Pages 2–4")).toBe(false);
    expect(hasEmDash("Uloženo – právě teď")).toBe(false);
    expect(hasEmDash("Draft (not sent)")).toBe(false);
    expect(hasEmDash("\u2014")).toBe(false);
    expect(hasEmDash(" \u2014 ")).toBe(true);
  });
});

describe("ASCII ellipsis in catalogue copy", () => {
  test("flags three ASCII dots and allows the Unicode horizontal ellipsis", () => {
    expect(hasAsciiEllipsis("Loading...")).toBe(true);
    expect(hasAsciiEllipsis("Načítání...")).toBe(true);
    expect(hasAsciiEllipsis("Loading…")).toBe(false);
    expect(hasAsciiEllipsis("Done.")).toBe(false);
  });
});

describe("stella brand form across inflected locales", () => {
  test("flags inflected stella in cs, sk, pl, hu, et, lt, lv and ignores German Stelle", () => {
    expect(hasInflectedStella("Přidat do stelly", "cs")).toBe(true);
    expect(hasInflectedStella("Otevřít stellu", "cs")).toBe(true);
    expect(hasInflectedStella("Otvoriť stellu", "sk")).toBe(true);
    expect(hasInflectedStella("Otwórz ze stelli", "pl")).toBe(true);
    expect(hasInflectedStella("Nyissa meg a stellát", "hu")).toBe(true);
    expect(hasInflectedStella("Lisa stellasse", "et")).toBe(true);
    expect(hasInflectedStella("Pridėti į stellą", "lt")).toBe(true);
    expect(hasInflectedStella("Atvērt stellā", "lv")).toBe(true);
    expect(hasInflectedStella("Přidat do aplikace stella", "cs")).toBe(false);
    expect(hasInflectedStella("Nyissa meg a stella alkalmazást", "hu")).toBe(
      false,
    );
    expect(hasInflectedStella("an der genauen Stelle öffnen", "de")).toBe(
      false,
    );
  });

  test("allows compound names after verbs and flags them after prepositions", () => {
    expect(hasBareUngrammaticalStella("Přidat do stella", "cs")).toBe(true);
    expect(hasBareUngrammaticalStella("Otevřít stella", "cs")).toBe(true);
    expect(hasBareUngrammaticalStella("Otvoriť stella", "sk")).toBe(true);
    expect(hasBareUngrammaticalStella("Přidat do aplikace stella", "cs")).toBe(
      false,
    );
    expect(hasBareUngrammaticalStella("Otevřít stella desktop", "cs")).toBe(
      false,
    );
    expect(hasBareUngrammaticalStella("Vytvořit ze stella Style", "cs")).toBe(
      true,
    );
  });

  test.each([
    ["cs", "v ve z ze do od k ke o na po při s u za bez pro přes mimo kromě"],
    ["sk", "v vo z zo do od k ku o na po pri s so u za bez pre cez mimo okrem"],
  ])(
    "flags every %s preposition before a bare or compound brand name",
    (locale, prepositions) => {
      for (const preposition of prepositions.split(" ")) {
        expect(
          hasBareUngrammaticalStella(`${preposition} stella`, locale),
        ).toBe(true);
        expect(
          hasBareUngrammaticalStella(
            `(${preposition.toUpperCase()} STELLA desktop)`,
            locale,
          ),
        ).toBe(true);
      }
    },
  );

  test.each([
    ["cs", "v aplikaci stella"],
    ["cs", "z aplikace stella desktop"],
    ["sk", "v aplikácii stella"],
    ["sk", "z aplikácie stella desktop"],
    ["cs", "úv stella"],
    ["cs", "Jak se stella liší?"],
    ["sk", "v stellač"],
    ["cs", "vo stella"],
    ["sk", "při stella"],
    ["de", "v stella"],
  ])("allows %s text %s", (locale, value) => {
    expect(hasBareUngrammaticalStella(value, locale)).toBe(false);
  });

  test.each([
    [
      "cs",
      "Ve stella desktop, ze stella Style a přes stella web.",
      "V aplikaci stella desktop, ze stylu stella Style a přes aplikaci stella web.",
    ],
    [
      "cs",
      "Ke stella, s stella a PŘI STELLA.",
      "K aplikaci stella, s aplikací stella a PŘI aplikaci stella.",
    ],
    [
      "sk",
      "Vo stella a zo stella cez stella desktop.",
      "V aplikácii stella a z aplikácie stella cez aplikáciu stella desktop.",
    ],
    [
      "sk",
      "Ku stella, s stella a pre stella.",
      "K aplikácii stella, s aplikáciou stella a pre aplikáciu stella.",
    ],
    [
      "cs",
      "V stella AI, s stella AI, přes stella Style, mimo stella Style a k stella AI.",
      "Ve službě stella AI, se službou stella AI, přes styl stella Style, mimo styl stella Style a ke službě stella AI.",
    ],
    [
      "sk",
      "So stella AI, zo stella Style, ku stella AI, cez stella AI a pri stella Style.",
      "So službou stella AI, zo štýlu stella Style, k službe stella AI, cez službu stella AI a pri štýle stella Style.",
    ],
    [
      "cs",
      "úv stella, v stellač, otevřít stella",
      "úv stella, v stellač, otevřít stella",
    ],
    ["de", "v stella", "v stella"],
  ])(
    "inserts the declined noun in %s text %s and is idempotent",
    (locale, value, expected) => {
      expect(fixStellaPrepositions(value, locale)).toEqual({
        value: expected,
        needsReview: [],
      });
      expect(fixStellaPrepositions(expected, locale)).toEqual({
        value: expected,
        needsReview: [],
      });
    },
  );

  test("reports ambiguous matches even when the same message can be partly fixed", () => {
    expect(
      fixStellaPrepositions(
        "Jak se stella liší v stella desktop? Na stella, za stella a po stella.",
        "cs",
      ),
    ).toEqual({
      value:
        "Jak se stella liší v aplikaci stella desktop? Na stella, za stella a po stella.",
      needsReview: ["Na stella", "za stella", "po stella"],
    });
    const value = "So stella, ide o stella, na stella, za stella a po stella.";
    expect(fixStellaPrepositions(value, "sk")).toEqual({
      value:
        "S aplikáciou stella, ide o stella, na stella, za stella a po stella.",
      needsReview: ["o stella", "na stella", "za stella", "po stella"],
    });
  });

  test("reads ICU prose without changing select keys, arguments, tags or escaping", () => {
    const input =
      "{v, select, stella {Ve <stella>STELLA AI</stella> a z <em>stella</em> Style '{x}'} other {v {stella} <v>registru</v>}}";
    const expected =
      "{v, select, stella {Ve službě <stella>stella AI</stella> a ze stylu <em>stella</em> Style '{x}'} other {v {stella} <v>registru</v>}}";
    expect(hasBareUngrammaticalStella(input, "cs")).toBe(true);
    expect(fixStellaPrepositions(input, "cs")).toEqual({
      value: expected,
      needsReview: [],
    });
    expect(hasBareUngrammaticalStella(expected, "cs")).toBe(false);
    expect(fixStellaPrepositions(expected, "cs")).toEqual({
      value: expected,
      needsReview: [],
    });
  });

  test("does not join words across ICU arguments or alternative branches", () => {
    const input = "{v, select, stella {v {stella} stella v} other {stella}}";
    expect(hasBareUngrammaticalStella(input, "cs")).toBe(false);
    expect(fixStellaPrepositions(input, "cs")).toEqual({
      value: input,
      needsReview: [],
    });
  });
});

describe("first-person app voice", () => {
  test("flags anthropomorphic 1st-person progress verbs in cs, sk, de and allows impersonal forms", () => {
    expect(hasFirstPersonAppVoice("Analyzuji…", "cs")).toBe(true);
    expect(hasFirstPersonAppVoice("Pracujem…", "sk")).toBe(true);
    expect(hasFirstPersonAppVoice("Ich lade das Dokument…", "de")).toBe(true);
    expect(hasFirstPersonAppVoice("Analyzuje se…", "cs")).toBe(false);
    expect(hasFirstPersonAppVoice("Prebieha spracovanie…", "sk")).toBe(false);
    expect(hasFirstPersonAppVoice("Dokument wird geladen…", "de")).toBe(false);
  });
});

describe("register drift", () => {
  test("flags pronouns that break the locale's established register", () => {
    expect(hasRegisterDrift("Dein Konto ist bereit", "de")).toBe(true);
    expect(hasRegisterDrift("Ihr Konto ist bereit", "de")).toBe(false);
    expect(hasRegisterDrift("Ordner {dir} öffnen", "de")).toBe(false);
    expect(hasRegisterDrift("Tvůj účet je připraven", "cs")).toBe(true);
    expect(hasRegisterDrift("Váš účet je připraven", "cs")).toBe(false);
    expect(hasRegisterDrift("Tvoj účet je pripravený", "sk")).toBe(true);
    expect(hasRegisterDrift("Si fue usted, ignore esto", "es")).toBe(true);
    expect(hasRegisterDrift("Si fuiste tú, ignora esto", "es")).toBe(false);
    expect(hasRegisterDrift("Neked küldtük", "hu")).toBe(true);
    expect(hasRegisterDrift("Önnek küldtük", "hu")).toBe(false);
    expect(hasRegisterDrift("Sinu konto on valmis", "et")).toBe(true);
    expect(hasRegisterDrift("Millega sa tegeled?", "et")).toBe(true);
    expect(hasRegisterDrift("Sul pole õigust", "et")).toBe(true);
    expect(hasRegisterDrift("Teie konto on valmis", "et")).toBe(false);
    expect(hasRegisterDrift("Kasuta {sa} väärtust", "et")).toBe(false);
    expect(hasRegisterDrift("Saada see uuesti", "et")).toBe(false);
  });
});

describe("findInternalIdArguments", () => {
  test("flags an argument that names a storage handle", () => {
    expect(findInternalIdArguments("Replace {blockId}")).toEqual(["blockId"]);
    expect(
      findInternalIdArguments(
        "{count, plural, one {# edit in {paraId}} other {# edits in {commentIds}}}",
      ),
    ).toEqual(["commentIds", "paraId"]);
  });

  test("accepts arguments that describe what the reader knows", () => {
    expect(
      findInternalIdArguments("Replace “{find}” with “{replace}”"),
    ).toEqual([]);
    expect(
      findInternalIdArguments(
        "{label, select, none {Rewrite a paragraph} other {Rewrite paragraph {label}}}",
      ),
    ).toEqual([]);
    expect(findInternalIdArguments("Paid {amount} on {valid}")).toEqual([]);
  });
});

describe("findIcuError", () => {
  test("returns null for valid ICU", () => {
    expect(findIcuError("{count, plural, one {#} other {#}}")).toBeNull();
  });

  test("returns a message for broken ICU", () => {
    expect(findIcuError("{count, plural, one {#}")).not.toBeNull();
  });
});

describe("findMissingPluralCategories", () => {
  test("flags Polish missing few/many for an English-shaped plural", () => {
    expect(
      findMissingPluralCategories("{n, plural, one {#} other {#}}", "pl"),
    ).toEqual(expect.arrayContaining(["n#few", "n#many"]));
  });

  test("passes when the locale needs only the present categories", () => {
    expect(
      findMissingPluralCategories("{n, plural, one {#} other {#}}", "de"),
    ).toEqual([]);
  });

  test("does not require cs/sk fractional-only `many` for integer UI counts", () => {
    expect(
      findMissingPluralCategories(
        "{n, plural, one {#} few {#} other {#}}",
        "cs",
      ),
    ).toEqual([]);
  });

  test("does not require the dormant es/fr/pt-BR `many` (exact millions)", () => {
    for (const locale of ["es", "fr", "pt-BR"]) {
      expect(
        findMissingPluralCategories("{n, plural, one {#} other {#}}", locale),
      ).toEqual([]);
    }
  });

  test("does not count exact selectors like =0 toward CLDR categories", () => {
    expect(
      findMissingPluralCategories(
        "{n, plural, =0 {none} one {#} other {#}}",
        "en",
      ),
    ).toEqual([]);
  });

  test("degrades to [] for an invalid locale code instead of throwing", () => {
    expect(
      findMissingPluralCategories("{n, plural, one {#} other {#}}", "!"),
    ).toEqual([]);
  });
});

describe("findUnusablePluralCategories", () => {
  test("flags a branch the locale never selects", () => {
    expect(
      findUnusablePluralCategories(
        "{n, plural, one {#} few {#} other {#}}",
        "de",
      ),
    ).toEqual(["n#few"]);
  });

  test("allows the optional cs/sk/lt and es/fr/it/pt-BR `many`", () => {
    for (const locale of ["cs", "sk", "lt"]) {
      expect(
        findUnusablePluralCategories(
          "{n, plural, one {#} few {#} many {#} other {#}}",
          locale,
        ),
      ).toEqual([]);
    }
    for (const locale of ["es", "fr", "it", "pt-BR"]) {
      expect(
        findUnusablePluralCategories(
          "{n, plural, one {#} many {#} other {#}}",
          locale,
        ),
      ).toEqual([]);
    }
  });

  test("passes every category the locale selects, Arabic's six included", () => {
    expect(
      findUnusablePluralCategories(
        "{n, plural, zero {#} one {#} two {#} few {#} many {#} other {#}}",
        "ar",
      ),
    ).toEqual([]);
  });

  test("reads an ordinal against the locale's ordinal categories", () => {
    expect(
      findUnusablePluralCategories(
        "{n, selectordinal, one {#st} two {#nd} few {#rd} other {#th}}",
        "en",
      ),
    ).toEqual([]);
    expect(
      findUnusablePluralCategories(
        "{n, selectordinal, one {#.} other {#.}}",
        "de",
      ),
    ).toEqual(["n#one"]);
  });

  test("checks a plural nested in another argument's branch", () => {
    expect(
      findUnusablePluralCategories(
        "{kind, select, file {{n, plural, two {#} other {#}}} other {}}",
        "en",
      ),
    ).toEqual(["n#two"]);
  });

  test("ignores exact selectors and an invalid locale code", () => {
    expect(
      findUnusablePluralCategories(
        "{n, plural, =0 {none} =2 {pair} one {#} other {#}}",
        "en",
      ),
    ).toEqual([]);
    expect(
      findUnusablePluralCategories("{n, plural, few {#} other {#}}", "!"),
    ).toEqual([]);
  });
});

describe("findDroppedPlurals", () => {
  test("flags a source plural flattened to plain interpolation", () => {
    expect(
      findDroppedPlurals("{count, plural, one {#} other {#}}", "{count} items"),
    ).toEqual(["count"]);
  });

  test("passes when the target keeps the plural", () => {
    expect(
      findDroppedPlurals(
        "{count, plural, one {#} other {#}}",
        "{count, plural, one {#} few {#} other {#}}",
      ),
    ).toEqual([]);
  });

  test("flags a plural that dropped the count from every branch", () => {
    expect(
      findDroppedPlurals(
        "{count, plural, one {# file} other {# files}}",
        "{count, plural, one {file} other {files}}",
      ),
    ).toEqual(["count"]);
  });

  test("allows one branch to omit the count when another shows it", () => {
    expect(
      findDroppedPlurals(
        "{count, plural, one {# file} other {# files}}",
        "{count, plural, one {jeden soubor} other {# souborů}}",
      ),
    ).toEqual([]);
  });

  test("does not count a nested plural's # as the outer count", () => {
    expect(
      findDroppedPlurals(
        "{count, plural, one {# file} other {# files}}",
        "{count, plural, one {{n, plural, other {#}}} other {{n, plural, other {#}}}}",
      ),
    ).toEqual(["count"]);
  });

  test("counts a {count, number} formatted node as showing the count", () => {
    expect(
      findDroppedPlurals(
        "{count, plural, one {# file} other {# files}}",
        "{count, plural, one {{count, number} soubor} other {{count, number} souborů}}",
      ),
    ).toEqual([]);
  });
});

describe("findDroppedExactSelectors", () => {
  test("flags a dropped source exact selector (=0 zero-state)", () => {
    expect(
      findDroppedExactSelectors(
        "{count, plural, =0 {No results} one {# result} other {# results}}",
        "{count, plural, one {# výsledek} few {# výsledky} other {# výsledků}}",
      ),
    ).toEqual(["count=0"]);
  });

  test("passes when the target keeps the source's exact selectors", () => {
    expect(
      findDroppedExactSelectors(
        "{count, plural, =0 {No results} other {# results}}",
        "{count, plural, =0 {Žádné} other {# výsledků}}",
      ),
    ).toEqual([]);
  });
});

describe("isSuppressed", () => {
  const baseline: LintBaseline = {
    placeholder: { "a.b": { cs: { source: "Open {x}", target: "Otevřít" } } },
    icu: {},
    plural: {},
    terminology: {},
  };

  test("suppresses only when both source and target are unchanged", () => {
    expect(
      isSuppressed({
        baseline,
        category: "placeholder",
        key: "a.b",
        locale: "cs",
        entry: {
          source: "Open {x}",
          target: "Otevřít",
        },
      }),
    ).toBe(true);
  });

  test("re-checks when the translation is edited", () => {
    expect(
      isSuppressed({
        baseline,
        category: "placeholder",
        key: "a.b",
        locale: "cs",
        entry: {
          source: "Open {x}",
          target: "Edited",
        },
      }),
    ).toBe(false);
  });

  test("re-checks when the en source changes under a stale translation", () => {
    expect(
      isSuppressed({
        baseline,
        category: "placeholder",
        key: "a.b",
        locale: "cs",
        entry: {
          source: "Open {x} and {y}",
          target: "Otevřít",
        },
      }),
    ).toBe(false);
  });
});

describe("terminology", () => {
  const fill = (value: string): Record<string, string> =>
    Object.fromEntries(LOCALES.map((locale) => [locale, value]));
  const rules = buildForbiddenRules(
    parseGlossary(
      JSON.stringify({
        verbs: [],
        legalConcepts: [
          {
            id: "matter",
            en: "Matter",
            forbidden: { de: ["Sache"] },
            translations: fill("x"),
          },
        ],
        ptBR: [],
      }),
    ),
  );

  test("flags a forbidden rendering when the source is about the concept", () => {
    expect(
      findForbiddenTerms({
        source: "Open this matter",
        target: "Diese Sache öffnen",
        locale: "de",
        rules,
      }),
    ).toEqual(["Sache"]);
  });

  test("does not fire when the source is unrelated to the concept", () => {
    expect(
      findForbiddenTerms({
        source: "A factual question",
        target: "Eine reine Sache",
        locale: "de",
        rules,
      }),
    ).toEqual([]);
  });

  test("matches whole words only (no substring false positives)", () => {
    expect(
      findForbiddenTerms({
        source: "Open this matter",
        target: "Sachenrecht gilt",
        locale: "de",
        rules,
      }),
    ).toEqual([]);
  });

  test("detects the concept when the source uses the plural trigger", () => {
    // "matters" (plural) still triggers the "Matter" concept.
    expect(
      findForbiddenTerms({
        source: "Manage your matters",
        target: "Diese Sache öffnen",
        locale: "de",
        rules,
      }),
    ).toEqual(["Sache"]);
  });

  test("matches an Arabic forbidden term carrying proclitics (ال/و prefixes)", () => {
    const arRules = buildForbiddenRules(
      parseGlossary(
        JSON.stringify({
          verbs: [],
          legalConcepts: [
            {
              id: "matter",
              en: "Matter",
              forbidden: { ar: ["قضية"] },
              translations: fill("x"),
            },
          ],
          ptBR: [],
        }),
      ),
    );
    // bare, ال-prefixed, and و+ال-prefixed forms all count.
    expect(
      findForbiddenTerms({
        source: "Open this matter",
        target: "افتح قضية",
        locale: "ar",
        rules: arRules,
      }),
    ).toEqual(["قضية"]);
    expect(
      findForbiddenTerms({
        source: "Open this matter",
        target: "افتح القضية",
        locale: "ar",
        rules: arRules,
      }),
    ).toEqual(["قضية"]);
    expect(
      findForbiddenTerms({
        source: "Open this matter",
        target: "والقضية مفتوحة",
        locale: "ar",
        rules: arRules,
      }),
    ).toEqual(["قضية"]);
  });
});

describe("terminology: keyExempt", () => {
  const fill = (value: string): Record<string, string> =>
    Object.fromEntries(LOCALES.map((locale) => [locale, value]));
  const rules = buildForbiddenRules(
    parseGlossary(
      JSON.stringify({
        verbs: [],
        legalConcepts: [
          {
            id: "template",
            en: "Template",
            forbidden: { cs: ["šablona"] },
            forbiddenAlways: { cs: ["šablonovač"] },
            keyExempt: ["documentProperties"],
            translations: fill("x"),
          },
        ],
        nouns: [],
        ptBR: [],
      }),
    ),
  );

  test("still flags the rendering on a key outside the exemption", () => {
    expect(
      findForbiddenTerms({
        source: "Template",
        target: "Šablona",
        locale: "cs",
        rules,
        key: "templates.studio.heading",
      }),
    ).toEqual(["šablona"]);
  });

  test("allows the rendering on an exempt key", () => {
    expect(
      findForbiddenTerms({
        source: "Template",
        target: "Šablona",
        locale: "cs",
        rules,
        key: "inspector.metadata.documentProperties.keys.template",
      }),
    ).toEqual([]);
  });

  test("exempts the ungated bans too, since the whole concept is exempt", () => {
    expect(
      findForbiddenTerms({
        source: "Something else entirely",
        target: "Šablonovač",
        locale: "cs",
        rules,
        key: "inspector.metadata.documentProperties.keys.template",
      }),
    ).toEqual([]);
  });

  test("cannot exempt a check that passes no key", () => {
    // Source-only callers have no key to match, so the ban still applies:
    // an exemption must never widen into "off everywhere" by omission.
    expect(
      findForbiddenTerms({
        source: "Template",
        target: "Šablona",
        locale: "cs",
        rules,
      }),
    ).toEqual(["šablona"]);
  });
});

describe("terminology: forbiddenAlways", () => {
  const fill = (value: string): Record<string, string> =>
    Object.fromEntries(LOCALES.map((locale) => [locale, value]));
  const rules = buildForbiddenRules(
    parseGlossary(
      JSON.stringify({
        verbs: [],
        legalConcepts: [],
        nouns: [
          {
            id: "item",
            en: "Item",
            forbiddenAlways: { cs: ["entita", "entity"], en: ["entity"] },
            translations: fill("x"),
          },
        ],
        ptBR: [],
      }),
    ),
  );

  test("flags the rendering even when the source never names the concept", () => {
    // The point of an unconditional ban: reword the en source and the stale
    // translation must still be caught.
    expect(
      findForbiddenTerms({
        source: "This document has no fields to view",
        target: "Tato entita nemá žádná pole k zobrazení",
        locale: "cs",
        rules,
        key: "workspaces.noFields",
      }),
    ).toEqual(["entita"]);
  });

  test("flags the banned wording in the English source itself", () => {
    const source = "This entity has no fields to view";
    expect(
      findForbiddenTerms({
        source,
        target: source,
        locale: "en",
        rules,
      }),
    ).toEqual(["entity"]);
  });

  test("still matches whole words only", () => {
    expect(
      findForbiddenTerms({
        source: "Usage entitlement",
        target: "Nárok entitlement",
        locale: "cs",
        rules,
      }),
    ).toEqual([]);
  });
});

describe("terminology: catalogue copy quality", () => {
  const guidance =
    "Use direct, specific, professional language instead of placeholder, promotional, or playful copy.";
  const fill = (value: string): Record<string, string> =>
    Object.fromEntries(LOCALES.map((locale) => [locale, value]));
  const forbiddenAlways = Object.fromEntries(
    ["en", ...LOCALES].map((locale) => [
      locale,
      ["Lorem ipsum", "seamless", "Oops", "\\p{Emoji}"],
    ]),
  );
  const rules = buildForbiddenRules(
    parseGlossary(
      JSON.stringify({
        verbs: [],
        legalConcepts: [],
        nouns: [
          {
            id: "catalogue-copy-quality",
            en: "Catalogue copy quality",
            guidance,
            forbiddenAlways,
            translations: fill("x"),
          },
        ],
        ptBR: [],
      }),
    ),
  );

  test.each(["Lorem ipsum dolor sit amet", "A seamless workflow", "Oops!"])(
    "rejects filler copy: %s",
    (value) => {
      expect(
        findForbiddenTerms({
          source: value,
          target: value,
          locale: "en",
          rules,
        }),
      ).not.toEqual([]);
    },
  );

  test("rejects emoji code points in every locale", () => {
    expect(
      findForbiddenTerms({
        source: "Saved",
        target: "Uloženo ✅",
        locale: "cs",
        rules,
      }),
    ).toEqual(["\\p{Emoji}"]);
  });

  test("reports the expected replacement tone", () => {
    expect(
      findForbiddenGuidance({
        source: "Oops!",
        target: "Oops!",
        locale: "en",
        rules,
      }),
    ).toEqual([guidance]);
  });

  test("allows concrete copy and non-emoji symbols", () => {
    expect(
      findForbiddenTerms({
        source: "File saved",
        target: "Soubor uložen § 10",
        locale: "cs",
        rules,
      }),
    ).toEqual([]);
  });
});

describe("terminology: key triggers and forbiddenOnKey", () => {
  const fill = (value: string): Record<string, string> =>
    Object.fromEntries(LOCALES.map((locale) => [locale, value]));
  const rules = buildForbiddenRules(
    parseGlossary(
      JSON.stringify({
        verbs: [],
        legalConcepts: [
          {
            id: "team",
            en: "Team",
            // firm: broad (unconditional). org: key-trigger always, word-trigger
            // unless the source is about "organiz-ing".
            forbidden: { de: ["Kanzlei"], en: ["firm"] },
            forbiddenOnKey: { de: ["Organisation"], en: ["organisation"] },
            keyTriggers: ["scopeTeam"],
            sourceExempt: ["organiz", "organis"],
            translations: fill("x"),
          },
        ],
        ptBR: [],
      }),
    ),
  );

  test("key trigger fires the rule even when English lacks the trigger word", () => {
    expect(
      findForbiddenTerms({
        source: "Everyone in the organisation",
        target: "Alle in der Organisation",
        locale: "de",
        rules,
        key: "knowledge.skills.form.scopeTeam",
      }),
    ).toEqual(["Organisation"]);
  });

  test("forbiddenOnKey fires on the word trigger when the source is not exempt", () => {
    // Source says "team member" (no "organiz-"); a target rendering it as an
    // organization member is caught even on a non-scope key.
    expect(
      findForbiddenTerms({
        source: "Choose an existing team member",
        target: "Ein Organisation hinzufügen",
        locale: "de",
        rules,
        key: "workspaces.members.addMemberDescription",
      }),
    ).toEqual(["Organisation"]);
  });

  test("sourceExempt suppresses word-trigger enforcement of forbiddenOnKey", () => {
    // Source also says "organize", so a Slavic/German org form renders that
    // word, not the team concept: not flagged on a non-scope key.
    expect(
      findForbiddenTerms({
        source: "Organize team activity",
        target: "Alle in der Organisation",
        locale: "de",
        rules,
        key: "workspaces.emptyMatters.description",
      }),
    ).toEqual([]);
  });

  test("key trigger ignores sourceExempt (scope labels are always strict)", () => {
    expect(
      findForbiddenTerms({
        source: "Organize the team",
        target: "Alle in der Organisation",
        locale: "de",
        rules,
        key: "knowledge.agentSkills.scopeTeam",
      }),
    ).toEqual(["Organisation"]);
  });

  test("forbidden (firm) words are enforced broadly via the word trigger", () => {
    expect(
      findForbiddenTerms({
        source: "team-wide list",
        target: "kanzleiweite Kanzlei",
        locale: "de",
        rules,
        key: "settings.anonymization.description",
      }),
    ).toEqual(["Kanzlei"]);
  });

  test("English self-check flags banned source wording on a key-trigger key", () => {
    expect(
      findForbiddenTerms({
        source: "Everyone in the organisation",
        target: "Everyone in the organisation",
        locale: "en",
        rules,
        key: "knowledge.agentSkills.scopeTeam",
      }),
    ).toEqual(["organisation"]);
  });

  test("no key and no word trigger means no enforcement", () => {
    expect(
      findForbiddenTerms({
        source: "Configure your organisation",
        target: "Alle in der Organisation",
        locale: "de",
        rules,
        key: "consent.scopeOnboarding",
      }),
    ).toEqual([]);
  });
});

// Guards the real glossary's Team-scope keyTriggers: every key this PR migrated
// to Team wording must stay covered by a source-side trigger, so an English
// regression that drops the word "team" (and thus the word trigger) is still
// caught via the key path. Loads the shipped glossary, not a synthetic stub, so
// the test breaks if a future edit removes one of these keyTriggers.
const realGlossaryPath = path.resolve(
  import.meta.dir,
  "../../../apps/web/src/i18n/glossary.json",
);
const realRules = buildForbiddenRules(
  parseGlossary(await Bun.file(realGlossaryPath).text()),
);

describe("terminology: Memory", () => {
  const banned = (key: string, source: string) =>
    findForbiddenTerms({
      key,
      source,
      target: source,
      locale: "en",
      rules: realRules,
    });
  test("the page and chat controls use Memory even when the title is absent", () => {
    expect(banned("memory.tabs.mine", "My notes")).toContain("note");
    expect(banned("chat.approval.memory.onlyYou", "Private note")).toContain(
      "note",
    );
    expect(banned("chat.memoryAttribution.title", "Memory notes")).toContain(
      "note",
    );
    expect(banned("memory.addPlaceholder", "Add to memory")).toEqual([]);
  });
  test("other features can mention notes alongside memory", () => {
    expect(
      banned(
        "chat.shared.personalContextOff",
        "Personal memory and website notes",
      ),
    ).toEqual([]);
  });
});

describe("terminology: real glossary covers migrated Team-scope keys", () => {
  // Each migrated key, with its English source as shipped and a regression that
  // reintroduces org/firm wording while dropping the word "team" (so only the
  // key path, not the source word, can trigger the rule).
  const migrated = [
    {
      key: "settings.organization.anonymization.description",
      regressed:
        "Curate the firm-wide deny list of terms the anonymization pipeline always masks",
    },
    {
      key: "settings.organization.anonymization.entriesHeading",
      regressed: "Firm-wide terms ({count})",
    },
    {
      key: "onboarding.catalogueThirdPartyDisclaimer",
      regressed: "verifying it is compliant with your firm's policies",
    },
    {
      key: "knowledge.skills.form.scopeTeam",
      regressed: "Everyone in the organisation",
    },
    {
      key: "knowledge.agentSkills.scopeTeam",
      regressed: "Everyone in the organisation",
    },
  ];

  for (const { key, regressed } of migrated) {
    test(`English regression to org/firm wording is caught on ${key}`, () => {
      expect(
        findForbiddenTerms({
          source: regressed,
          target: regressed,
          locale: "en",
          rules: realRules,
          key,
        }),
      ).not.toEqual([]);
    });
  }

  test("a target-locale org regression is caught on the member key", () => {
    // de "Organisationsmitglied" reintroduced where Team wording is required.
    expect(
      findForbiddenTerms({
        source: "Choose an existing team member to add to this matter",
        target:
          "Ein bestehendes Organisationsmitglied zu dieser Akte hinzufügen",
        locale: "de",
        rules: realRules,
        key: "workspaces.members.addMemberDescription",
      }),
    ).not.toEqual([]);
  });

  test("genuinely org-scoped keys are not flagged (no over-broadening)", () => {
    // settings.organization.renameTitle is legitimately about the org entity;
    // its source has no "team" word and its path is not a Team-scope trigger.
    expect(
      findForbiddenTerms({
        source: "Rename organization",
        target: "Rename organization",
        locale: "en",
        rules: realRules,
        key: "settings.organization.renameTitle",
      }),
    ).toEqual([]);
  });

  const loadingRegressions = [
    { locale: "en", value: "Analyzing..." },
    { locale: "ar", value: "جارٍ التحليل..." },
    { locale: "cs", value: "Analyzování..." },
    { locale: "sk", value: "Analyzovanie..." },
    { locale: "pl", value: "Analizowanie..." },
    { locale: "de", value: "Analyse..." },
    { locale: "et", value: "Analüüsimine..." },
    { locale: "hu", value: "Elemzés..." },
    { locale: "lt", value: "Analizuojama..." },
    { locale: "lv", value: "Analizē..." },
    { locale: "es", value: "Analizando..." },
    { locale: "fr", value: "Analyse..." },
    { locale: "pt-BR", value: "Analisando..." },
  ];

  for (const { locale, value } of loadingRegressions) {
    test(`${locale} standalone Loading cannot regress to analysis copy`, () => {
      expect(
        findForbiddenTerms({
          source: "Loading",
          target: value,
          locale,
          rules: realRules,
          key: "common.loading",
        }),
      ).toEqual([value]);
    });
  }
});

describe("terminology: Matter stays canonical in search", () => {
  test("the search kind remains protected if its English source is reworded", () => {
    expect(
      findForbiddenTerms({
        source: "Client work",
        target: "Věc",
        locale: "cs",
        rules: realRules,
        key: "search.kinds.matter",
      }),
    ).toEqual(["Věc"]);
  });

  test("Czech case-law uses of věc remain outside the Matter concept", () => {
    expect(
      findForbiddenTerms({
        source: "No case was found for this court and case number.",
        target: "Pro tento soud a sp. zn. nebyla nalezena věc.",
        locale: "cs",
        rules: realRules,
        key: "workspaces.infosoud.notFound",
      }),
    ).toEqual([]);
  });

  test("every locale derives the search kind from the canonical Matter term", async () => {
    const glossary = parseGlossary(await Bun.file(realGlossaryPath).text());
    const matter = glossary.legalConcepts.find(({ id }) => id === "matter");
    expect(matter).toBeDefined();

    const englishCatalogue = await Bun.file(
      path.resolve(
        import.meta.dir,
        "../../../apps/web/src/i18n/namespaces/en/core.json",
      ),
    ).json();
    expect(englishCatalogue.search.kinds.matter).toBe(matter?.en);

    for (const locale of LOCALES) {
      const catalogue = await Bun.file(
        path.resolve(
          import.meta.dir,
          `../../../apps/web/src/i18n/namespaces/${locale}/core.json`,
        ),
      ).json();
      expect(catalogue.search.kinds.matter).toBe(matter?.translations[locale]);
    }
  });
});

describe("terminology: matter transfers", () => {
  test("declined matter synonyms are rejected even when English only names placeholders", () => {
    const source =
      "{fileName} belongs to {sourceMatterName}. Copy it into {matterName}.";
    for (const [locale, term] of [
      ["cs", "případ"],
      ["cs", "případu"],
      ["cs", "případem"],
      ["sk", "prípadu"],
      ["sk", "prípadoch"],
      ["de", "Angelegenheit"],
      ["et", "asja"],
    ] as const) {
      expect(
        findForbiddenTerms({
          source,
          target: term,
          locale,
          rules: realRules,
          key: "inspector.groups.fileMoveDescription",
        }),
      ).toContain(term);
    }
  });

  test("ordinary in-case idioms outside matter copy remain valid", () => {
    expect(
      findForbiddenTerms({
        source: "In case of an error",
        target: "V případě chyby",
        locale: "cs",
        rules: realRules,
        key: "errors.example",
      }),
    ).toEqual([]);
    expect(
      findForbiddenTerms({
        source: "In case of an error",
        target: "V prípade chyby",
        locale: "sk",
        rules: realRules,
        key: "errors.example",
      }),
    ).toEqual([]);
  });
});

describe("bare error messages", () => {
  test("a message that only says something failed is bare", () => {
    for (const message of [
      "Error",
      "Error:",
      "error.",
      "Something went  wrong",
      "An unexpected error occurred!",
      "Oops\u2026",
      "Action failed",
    ]) {
      expect(isBareErrorMessage(message)).toBe(true);
    }
  });

  test("a message that says what failed or what to do is not bare", () => {
    for (const message of [
      "Something went wrong. Try again, or reload the page if it keeps happening.",
      "Something went wrong. Please try again.",
      "Recent activity could not be loaded.",
      "Failed",
    ]) {
      expect(isBareErrorMessage(message)).toBe(false);
    }
  });

  test("reports the keys of bare messages", () => {
    expect(
      findBareErrors({
        "common.somethingWentWrong":
          "Something went wrong. Try again, or reload the page if it keeps happening.",
        "billing.saveFailed": "Something went wrong",
        "common.error": "Error",
      }),
    ).toEqual(["billing.saveFailed", "common.error"]);
  });

  test("the MCP app catalog has no bare message", async () => {
    const catalogPath = path.resolve(
      import.meta.dir,
      "../../api-contract/src/mcp-app-messages.json",
    );
    const catalog: unknown = JSON.parse(await Bun.file(catalogPath).text());
    const en = isPlainRecord(catalog) ? catalog["en"] : undefined;
    if (!isPlainRecord(en)) {
      throw new Error(`${catalogPath} has no en messages`);
    }
    expect(
      Object.entries(en)
        .filter(
          ([, value]) => typeof value === "string" && isBareErrorMessage(value),
        )
        .map(([key]) => key),
    ).toEqual([]);
  });
});

test("the plural check reads the en source and untranslated copies as well", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "i18n-lint-plurals-"));
  const langs = path.join(directory, "langs");
  try {
    await mkdir(langs);
    await writeFile(
      path.join(directory, "glossary.json"),
      JSON.stringify({ verbs: [], legalConcepts: [], ptBR: [] }),
    );
    const source = {
      files: "{n, plural, one {# file} other {# files}}",
      onlyOther: "{n, plural, other {# items}}",
      dead: "{n, plural, one {# day} few {# days} other {# days}}",
    };
    const catalogs = {
      en: source,
      // An untranslated copy still shows in Polish.
      pl: {
        ...source,
        dead: "{n, plural, one {#} few {#} many {#} other {#}}",
      },
      cs: {
        files:
          "{n, plural, one {# soubor} few {# soubory} many {# souboru} other {# souborů}}",
        onlyOther:
          "{n, plural, one {# položka} few {# položky} other {# položek}}",
        dead: "{n, plural, one {# den} few {# dny} other {# dní}}",
      },
    };
    for (const [locale, catalog] of Object.entries(catalogs)) {
      await writeFile(
        path.join(langs, `${locale}.json`),
        JSON.stringify(catalog),
      );
    }
    const subprocess = Bun.spawn(
      [
        process.execPath,
        path.join(import.meta.dir, "i18n-lint.ts"),
        langs,
        "--write-baseline",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [exitCode, stdout, stderr] = await Promise.all([
      subprocess.exited,
      new Response(subprocess.stdout).text(),
      new Response(subprocess.stderr).text(),
    ]);
    expect(exitCode, stdout + stderr).toBe(0);
    const baseline: unknown = JSON.parse(
      await readFile(path.join(directory, "i18n-lint-baseline.json"), "utf-8"),
    );
    const plural = isPlainRecord(baseline) ? baseline["plural"] : undefined;
    if (!isPlainRecord(plural)) {
      throw new Error("The baseline has no plural section");
    }
    const flagged = Object.entries(plural)
      .flatMap(([key, byLocale]) =>
        isPlainRecord(byLocale)
          ? Object.keys(byLocale).map((locale) => `${locale} ${key}`)
          : [],
      )
      .toSorted();
    // en: `onlyOther` lacks `one`, `dead` names a `few` English never
    // selects; the Polish copies lack few/many; Czech `many` is optional.
    expect(flagged).toEqual([
      "en dead",
      "en onlyOther",
      "pl files",
      "pl onlyOther",
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test.each(["nested-last", "literal-last"])(
  "lint baseline keeps the last flattened value with %s",
  async (order) => {
    const directory = await mkdtemp(path.join(tmpdir(), "i18n-lint-records-"));
    const langs = path.join(directory, "langs");
    try {
      await mkdir(langs);
      await writeFile(
        path.join(directory, "glossary.json"),
        JSON.stringify({ verbs: [], legalConcepts: [], ptBR: [] }),
      );
      const source =
        order === "nested-last"
          ? {
              "nested.key": "Hello {person}",
              nested: { key: "Hello {name}" },
              second: "Goodbye {person}",
            }
          : {
              nested: { key: "Hello {name}" },
              "nested.key": "Hello {person}",
              second: "Goodbye {person}",
            };
      const target =
        order === "nested-last"
          ? {
              "nested.key": "Hallo {person}",
              nested: { key: "Hallo {user}" },
              second: "Tschüss {user}",
            }
          : {
              nested: { key: "Hallo {user}" },
              "nested.key": "Hallo {person}",
              second: "Tschüss {user}",
            };
      await writeFile(path.join(langs, "en.json"), JSON.stringify(source));
      for (const locale of ["fr", "de"]) {
        await writeFile(
          path.join(langs, `${locale}.json`),
          JSON.stringify(target),
        );
      }
      const subprocess = Bun.spawn(
        [
          process.execPath,
          path.join(import.meta.dir, "i18n-lint.ts"),
          langs,
          "--write-baseline",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [exitCode, stdout, stderr] = await Promise.all([
        subprocess.exited,
        new Response(subprocess.stdout).text(),
        new Response(subprocess.stderr).text(),
      ]);
      const result = { exitCode, output: stdout + stderr };
      expect(result.exitCode, result.output).toBe(0);
      const entry = { source: "Goodbye {person}", target: "Tschüss {user}" };
      const nested = { source: "Hello {name}", target: "Hallo {user}" };
      const placeholder =
        order === "nested-last"
          ? {
              "nested.key": { de: nested, fr: nested },
              second: { de: entry, fr: entry },
            }
          : { second: { de: entry, fr: entry } };
      expect(result.output).toContain(
        `${order === "nested-last" ? 4 : 2} grandfathered violations.`,
      );
      expect(
        await readFile(
          path.join(directory, "i18n-lint-baseline.json"),
          "utf-8",
        ),
      ).toBe(
        `${JSON.stringify({ placeholder, icu: {}, plural: {}, terminology: {} }, null, 2)}\n`,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

describe("terminology: sign-in terms in the real glossary", () => {
  // The wording each flagged string carried before the glossary owned these
  // concepts, with the string's English source and key as shipped.
  const regressions = [
    {
      locale: "lt",
      key: "auth.sso.errors.unavailable",
      source: "Single sign-on is not available on this deployment.",
      regressed: "Vienkartinis prisijungimas šiame diegime nepasiekiamas.",
      fixed: "Bendroji autentifikacija šiame diegime nepasiekiama.",
    },
    {
      locale: "lv",
      key: "settings.organization.sso.title",
      source: "Single sign-on",
      regressed: "Vienotā pieteikšanās (SSO)",
      fixed: "Vienotā pierakstīšanās (SSO)",
    },
    {
      locale: "sk",
      key: "settings.organization.sso.title",
      source: "Single sign-on",
      regressed: "Jednotné prihlásenie (SSO)",
      fixed: "Jediné prihlásenie (SSO)",
    },
    {
      locale: "ar",
      key: "auth.sso.errors.emailUnverified",
      source: "Your identity provider did not return a verified email.",
      regressed: "لم يرجع مزود الهوية عنوان بريد إلكتروني موثقًا.",
      fixed: "لم يرجع موفر الهوية عنوان بريد إلكتروني موثقًا.",
    },
    {
      locale: "ar",
      key: "auth.sso.errors.emailDomainNotAllowed",
      source: "Your email domain is not allowed for this provider.",
      regressed: "نطاق بريدك الإلكتروني غير مسموح به لهذا المزود.",
      fixed: "نطاق بريدك الإلكتروني غير مسموح به لهذا الموفر.",
    },
  ];

  for (const { locale, key, source, regressed, fixed } of regressions) {
    test(`${locale} ${key}: the old wording fails and the glossary term passes`, () => {
      expect(
        findForbiddenTerms({
          source,
          target: regressed,
          locale,
          rules: realRules,
          key,
        }),
      ).not.toEqual([]);
      expect(
        findForbiddenTerms({
          source,
          target: fixed,
          locale,
          rules: realRules,
          key,
        }),
      ).toEqual([]);
    });
  }

  test("an SSO string whose English says only SSO is held to the term by its key", () => {
    expect(
      findForbiddenTerms({
        source: "SSO is not available.",
        target: "Vienkartinis prisijungimas nepasiekiamas.",
        locale: "lt",
        rules: realRules,
        key: "auth.sso.errors.unavailable",
      }),
    ).toEqual(["vienkartinis prisijungimas"]);
  });

  test("a one-time code keeps its own wording outside SSO strings", () => {
    expect(
      findForbiddenTerms({
        source: "Your one-time code has expired. Request a new code.",
        target:
          "Jūsų vienkartinio kodo galiojimas baigėsi. Paprašykite naujo kodo.",
        locale: "lt",
        rules: realRules,
        key: "auth.oneTimeCodeExpired",
      }),
    ).toEqual([]);
  });
});

describe("terminology: the organization in the real glossary", () => {
  const check = (locale: string, key: string, source: string, target: string) =>
    findForbiddenTerms({ source, target, locale, rules: realRules, key });

  test.each([
    {
      locale: "cs",
      key: "auth.sso.company.eyebrow",
      source: "Single sign-on",
      regressed: "Firemní přihlášení",
      fixed: "Jednotné přihlášení",
    },
    {
      locale: "cs",
      key: "settings.organization.sso.wizard.savedNext",
      source: "Now try signing in with your work account.",
      regressed: "Nyní vyzkoušejte přihlášení svým firemním účtem.",
      fixed: "Nyní vyzkoušejte přihlášení svým pracovním účtem.",
    },
    {
      locale: "sk",
      key: "settings.organization.sso.wizard.savedNext",
      source: "Now try signing in with your work account.",
      regressed: "Teraz vyskúšajte prihlásenie svojím firemným účtom.",
      fixed: "Teraz vyskúšajte prihlásenie svojím pracovným účtom.",
    },
    {
      locale: "cs",
      key: "settings.organization.sso.overview.domainTitle",
      source: "Verify your organization's domain",
      regressed: "Ověřte doménu společnosti",
      fixed: "Ověřte doménu organizace",
    },
  ])(
    "$locale $key: the old wording fails and the glossary term passes",
    ({ locale, key, source, regressed, fixed }) => {
      expect(check(locale, key, source, regressed)).not.toEqual([]);
      expect(check(locale, key, source, fixed)).toEqual([]);
    },
  );

  test("a third-party company keeps its own word where the English names no organization", () => {
    expect(
      check(
        "cs",
        "auth.sso.company.passwordNote.microsoft",
        "You enter your password only at Microsoft.",
        "Heslo zadáváte pouze u společnosti Microsoft.",
      ),
    ).toEqual([]);
  });

  test("the legal term for a trade name and a practice area's name are exempt by key", () => {
    expect(
      check(
        "cs",
        "catalogue.toolDescriptions.denue",
        "Search by trade name.",
        "Vyhledávání podle obchodní firmy.",
      ),
    ).toEqual([]);
    expect(
      check(
        "cs",
        "publicTools.practiceAreas.corporate",
        "Corporate law",
        "Korporátní právo",
      ),
    ).toEqual([]);
  });
});

describe("chat and matter labels", () => {
  const checkLabel = (
    key: string,
    source: string,
    locale = "en",
    target = source,
  ) => findForbiddenTerms({ key, source, target, locale, rules: realRules });

  test("chat labels follow the local term and leave email threads alone", () => {
    expect(checkLabel("chat.renameThread", "Rename conversation")).toContain(
      "conversation",
    );
    expect(checkLabel("chat.noThreads", "No threads yet")).toContain("thread");
    expect(
      checkLabel("chat.deleteThread", "Delete chat", "cs", "Smazat konverzaci"),
    ).toContain("konverzaci");
    expect(
      checkLabel(
        "chat.deleteThread",
        "Delete chat",
        "fr",
        "Supprimer la conversation",
      ),
    ).toEqual([]);
    expect(checkLabel("inbox.openThread", "Open email thread")).toEqual([]);
  });

  test("anonymization uses matter terms and sharing names a person", () => {
    expect(
      checkLabel(
        "inspector.anonymization.emptyState",
        "No workspace terms yet",
      ),
    ).toContain("workspace terms");
    expect(
      checkLabel(
        "errors.apiCodes.chatShareInviteeIsOwner",
        "Choose a colleague",
      ),
    ).toContain("colleague");
    expect(
      checkLabel(
        "errors.apiCodes.chatShareInviteeIsOwner",
        "Choose another person",
      ),
    ).toEqual([]);
  });
});

import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { assertProperty } from "@stll/property-testing";
import { normalizeUnicode } from "@stll/text-normalize";

import {
  knownValueRangesIn,
  knownValuesOf,
} from "@/api/handlers/chat/known-value-forms";
import {
  sharedSpellingOf,
  SPELLING_DIFFERENCES,
} from "@/api/handlers/chat/same-value";
import {
  createChatThirdPartyBoundary,
  deanonymizeFromBoundary,
  prepareTextForThirdParty,
} from "@/api/handlers/chat/third-party-boundary";
import type { ChatAnonRestoration } from "@/api/handlers/chat/types";
import { toSafeId } from "@/api/lib/branded-types";
import { anonymizeTextFields } from "@/api/mcp/anonymization";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

type Detector = typeof anonymizeTextFields;

/** Recognises nothing, so only what the thread knows is replaced. */
const recogniseNothing: Detector = async ({ fields }) =>
  await Promise.resolve(
    Result.ok({
      entityCount: 0,
      fields: [...fields],
      redactionMap: new Map<string, string>(),
    }),
  );

const requestOf = (
  threadRestorations: readonly ChatAnonRestoration[],
  anonymizeFields: Detector = recogniseNothing,
) => {
  const boundary = createChatThirdPartyBoundary({
    anonymizationScopeId: "workspace-A",
    anonymizeFields,
    organizationId: toSafeId<"organization">(
      "11111111-1111-4111-8111-111111111111",
    ),
    scopedDb: createScopedDbMock({}).scopedDb,
    sendMode: CHAT_SEND_MODE.anonymized,
    placeholderStore: { type: "none" },
    threadRestorations,
  });
  return boundary.type === "anonymized"
    ? boundary
    : panic("The boundary is not anonymized");
};

type Request = ReturnType<typeof requestOf>;

const send = async (boundary: Request, text: string): Promise<string> =>
  Result.unwrap(await prepareTextForThirdParty({ boundary, text }));

const restored = (boundary: Request, text: string): string =>
  deanonymizeFromBoundary({ boundary, text });

const COMPANY = {
  original: "Harbourline s.r.o.",
  placeholder: "[ORGANIZATION_1]",
};
const EMAIL = {
  original: "info@harbourline.example",
  placeholder: "[EMAIL_ADDRESS_1]",
};

describe("a value a thread knows", () => {
  test("has a placeholder of its label for each spelling", async () => {
    const request = requestOf([COMPANY, EMAIL]);
    const text =
      "Dodá HARBOURLINE S.R.O. nebo Harbourline\ns.r.o., INFO@harbourline.example. Harbourline s.r.o. a HARBOURLINE S.R.O.";
    const sent = await send(request, text);

    expect(sent).toBe(
      "Dodá [ORGANIZATION_2] nebo [ORGANIZATION_3], [EMAIL_ADDRESS_2]. [ORGANIZATION_1] a [ORGANIZATION_2]",
    );
    expect(restored(request, sent)).toBe(text);
  });

  test("shares its placeholder with the spelling an edit finds by it", async () => {
    const request = requestOf([COMPANY]);
    const sent = await send(request, "Dodá Harbourline\u00A0s.r.o. dnes.");

    expect(sent).toBe("Dodá [ORGANIZATION_1] dnes.");
    expect(restored(request, sent)).toBe("Dodá Harbourline s.r.o. dnes.");
  });

  test("keeps the placeholder of a spelling that is written again", async () => {
    const first = requestOf([COMPANY]);
    await send(first, "HARBOURLINE S.R.O.");
    const thread = [...first.redactionMap].map(([placeholder, original]) => ({
      original,
      placeholder,
    }));

    expect(
      await send(requestOf([COMPANY, ...thread]), "a HARBOURLINE S.R.O."),
    ).toBe("a [ORGANIZATION_2]");
  });

  test("keeps its first spelling when the detector finds another", async () => {
    const thread = [{ original: "Tomáš Vrbický", placeholder: "[PERSON_1]" }];
    const request = requestOf(thread, anonymizeTextFields);
    const sent = await send(
      request,
      "Smlouvu podepsal Tomáš\u00A0Vrbický a TOMÁŠ VRBICKÝ.",
    );

    expect(sent).toMatch(/^Smlouvu podepsal \[PERSON_1\] a \[PERSON_\d+\]\.$/u);
    expect(restored(request, sent)).toBe(
      "Smlouvu podepsal Tomáš Vrbický a TOMÁŠ VRBICKÝ.",
    );
  });

  test("is one placeholder with a value it shares a word with", async () => {
    const request = requestOf([
      COMPANY,
      { original: "s.r.o. a synové", placeholder: "[ORGANIZATION_2]" },
    ]);
    const text =
      "Dodá HARBOURLINE\u200BS.R.O. A SYNOVÉ nebo Harbourline s.r.o. a synové, nebo Harbourline s.r.o. dnes.";
    const sent = await send(request, text);

    expect(sent).toMatch(
      /^Dodá \[\w+_\d+\] nebo \[\w+_\d+\], nebo \[ORGANIZATION_1\] dnes\.$/u,
    );
    expect(new Set(sent.match(/\[\w+\]/gu)).size).toBe(3);
    expect(restored(request, sent)).toBe(text);
  });

  test("comes back as it was written, or as an edit finds it", async () => {
    const spelling = fc.constantFrom(
      "Harbourline s.r.o.",
      "HARBOURLINE S.R.O.",
      "Harbourline\u00A0s.r.o.",
      "HARBOURLINE\u202FS.R.O.",
      "Harbourline  s.r.o.",
      "Harbourline\ts.r.o.",
      "Harbourline\r\ns.r.o.",
      "Harbour\u00ADline s.r.o.",
      "Vrbický",
      "Vrbicky\u0301",
      "VRBICKÝ",
      "harbourline",
    );
    await assertProperty(
      "comes back as it was written, or as an edit finds it",
      fc.asyncProperty(
        fc.array(
          fc.tuple(spelling, fc.constantFrom(" ", ", ", "\n\n", " a ")),
          {
            maxLength: 10,
            minLength: 1,
          },
        ),
        fc.array(spelling, { maxLength: 3 }),
        async (parts, before) => {
          const request = requestOf([
            COMPANY,
            { original: "Vrbický", placeholder: "[PERSON_1]" },
          ]);
          await send(request, before.join("; "));
          const text = parts.flat().join("");
          const sent = await send(request, text);
          const back = restored(request, sent);

          expect(sharedSpellingOf(back)).toBe(sharedSpellingOf(text));
          if (
            sharedSpellingOf(text) === text &&
            before.every((value) => sharedSpellingOf(value) === value)
          ) {
            expect(back).toBe(text);
          }
          expect(sent).not.toMatch(
            /Harbourline\s+s|HARBOURLINE|Vrbick|VRBICK/u,
          );
          expect(await send(request, text)).toBe(sent);
        },
      ),
    );
  });
});

test("a spelling shares a placeholder exactly where the table says so", async () => {
  for (const { example, name, placeholder } of SPELLING_DIFFERENCES) {
    const [plain, other] = example;
    // await-in-loop: each pair is a thread of its own.
    const sent = await send(
      requestOf([{ original: plain, placeholder: "[ORGANIZATION_1]" }]),
      `x ${other} y`,
    );
    expect(`${name}: ${sent}`).toBe(
      `${name}: x [ORGANIZATION_${placeholder === "shared" ? 1 : 2}] y`,
    );
  }
});

const PERSON = { original: "Tomáš Vrbický", placeholder: "[PERSON_1]" };

describe("a person a thread knows", () => {
  for (const [spelling, written] of [
    ["another form", "s Tomášem Vrbickým"],
    ["no-break space", "s Tomášem\u00A0Vrbickým"],
    ["thin space", "s Tomášem\u2009Vrbickým"],
    ["wide gap", "s Tomášem     Vrbickým"],
    ["line break", "s Tomášem \r\n Vrbickým"],
    ["soft hyphens", "s Tomá\u00ADšem Vrbic\u00ADkým"],
    ["zero-width space", "s To\u200Bmášem Vrbickým"],
    ["decomposed", normalizeUnicode("s Tomášem Vrbickým", "NFD")],
    ["capitals", "s TOMÁŠEM VRBICKÝM"],
    ["small letters", "s tomášem vrbickým"],
  ] as const) {
    test(`has one placeholder: ${spelling}`, async () => {
      const text = `Jednali jsme ${written} o ceně.`;
      const request = requestOf([PERSON]);
      const sent = await send(request, text);

      expect(sent).toBe("Jednali jsme s [PERSON_2] o ceně.");
      expect(restored(request, sent)).toBe(text);
    });
  }

  test("is found beside what a character without width parts", async () => {
    expect(
      await send(requestOf([PERSON]), "Dle smlouvy\u200BVrbickému platí."),
    ).toBe("Dle smlouvy\u200B[PERSON_2] platí.");
  });

  test("is two places over a blank line", async () => {
    expect(
      await send(requestOf([PERSON]), "Zapsal Tomášem\n\nVrbickým se"),
    ).toBe("Zapsal [PERSON_2]\n\n[PERSON_3] se");
  });

  test("is found in any letter case when known in small letters", async () => {
    for (const written of [
      "tomáš vrbický",
      "Tomáš Vrbický",
      "TOMÁŠ VRBICKÝ",
      "TOMÁŠ\u00A0VRBICKÝ",
    ]) {
      const request = requestOf([
        { original: "tomáš vrbický", placeholder: "[PERSON_1]" },
      ]);
      const text = `Podepsal ${written}, jednatel.`;
      // await-in-loop: each spelling is a thread of its own.
      const sent = await send(request, text);

      expect(sent).toMatch(/^Podepsal \[PERSON_[12]\], jednatel\.$/u);
      expect(restored(request, sent)).toBe(text);
    }
  });

  test("is known by a value in any spelling", async () => {
    for (const original of [
      "Tomáš\u00A0Vrbický",
      "Tomáš\nVrbický",
      "Tomáš Vrbic\u00ADký",
      normalizeUnicode(PERSON.original, "NFD"),
    ]) {
      // await-in-loop: each spelling is a thread of its own.
      expect(
        await send(requestOf([{ ...PERSON, original }]), "s Vrbickým dnes"),
      ).toBe("s [PERSON_2] dnes");
    }
  });
});

test("the values the detector finds are replaced in later spellings", async () => {
  const first = requestOf([], anonymizeTextFields);
  await send(
    first,
    "Smlouvu podepsal Tomáš Vrbický, narozen 1. 2. 1980. Dodavatelem je Harbourline s.r.o.",
  );
  const thread = [...first.redactionMap].map(([placeholder, original]) => ({
    original,
    placeholder,
  }));
  for (const [text, expected] of [
    [
      "Dodavatelem je HARBOURLINE S.R.O. a platí to.",
      "Dodavatelem je [ORGANIZATION] a platí to.",
    ],
    [
      "Dodavatelem je Harbour\u00ADline\ns.r.o. a platí to.",
      "Dodavatelem je [ORGANIZATION] a platí to.",
    ],
    [
      "Dodavatelem je Harbourline  s.r.o. a platí to.",
      "Dodavatelem je [ORGANIZATION] a platí to.",
    ],
    [
      "Jednali jsme s TOMÁŠEM VRBICKÝM o ceně.",
      "Jednali jsme s [PERSON] o ceně.",
    ],
    [
      "Jednali jsme s Tomášem\r\nVrbickým o ceně.",
      "Jednali jsme s [PERSON] o ceně.",
    ],
    [
      normalizeUnicode("Jednali jsme s Tomášem Vrbickým o ceně.", "NFD"),
      normalizeUnicode("Jednali jsme s [PERSON] o ceně.", "NFD"),
    ],
  ] as const) {
    const later = requestOf(thread, anonymizeTextFields);
    // await-in-loop: each text is a request of its own.
    const sent = await send(later, text);

    expect(sent.replaceAll(/_\d+\]/gu, "]")).toBe(expected);
    expect(restored(later, sent)).toBe(text);
  }
});

describe("a character without width between two words", () => {
  for (const [name, text, known, expected] of [
    [
      "a decomposed letter",
      "Dle smlouvy\u200BVrbicky\u0301",
      "Tomáš Vrbický",
      "Dle smlouvy\u200B[PERSON_2]",
    ],
    [
      "an apostrophe",
      "Dle smlouvy\u200BO\u2019Connor",
      "Patrick O'Connor",
      "Dle smlouvy\u200B[PERSON_2]",
    ],
  ] as const) {
    test(`leaves a name found: ${name}`, async () => {
      const request = requestOf([
        { original: known, placeholder: "[PERSON_1]" },
      ]);
      const sent = await send(request, text);

      expect(sent).toBe(expected);
      expect(restored(request, sent)).toBe(text);
    });
  }

  test("leaves a name found that ends inside another value", async () => {
    const request = requestOf([
      { original: "Patrick O'Connor", placeholder: "[PERSON_1]" },
      { original: "s.r.o. a", placeholder: "[ORGANIZATION_1]" },
    ]);
    const text = "Dodá O\u2019Connor\u200Bs.r.o. a smlouvy.";
    const sent = await send(request, text);

    expect(sent).toMatch(/^Dodá \[\w+_\d+\] smlouvy\.$/u);
    expect(restored(request, sent)).toBe(text);
  });

  test("hides no known value", async () => {
    const word = fc.constantFrom(
      "smlouvy",
      "HARBOURLINE",
      "Harbourline",
      "s.r.o.",
      "Tomášem",
      "Vrbickým",
      "Vrbicky\u0301",
      "VRBICKÝ",
      "O\u2019Connor",
      "von",
      "a",
    );
    const gap = fc
      .tuple(
        fc.constantFrom("", " "),
        fc.constantFrom("\u200B", "\u00AD", "\u2060", "\uFEFF"),
        fc.constantFrom("", " "),
      )
      .map((parts) => parts.join(""));
    const known = knownValuesOf([
      { order: 0, type: "person", value: "Tomáš Vrbický" },
      { order: 1, type: "person", value: "Patrick O'Connor" },
      { order: 2, type: "other", value: "Harbourline s.r.o." },
      { order: 3, type: "other", value: "Harbourline" },
      { order: 4, type: "other", value: "s.r.o. a" },
    ]);
    /** The numbers of the words a known value covers. */
    const covered = (words: readonly string[], gaps: readonly string[]) => {
      let text = "";
      const places = words.map((value, index) => {
        text += index === 0 ? "" : (gaps[index - 1] ?? " ");
        const start = text.length;
        text += value;
        return { end: text.length, start };
      });
      const ranges = knownValueRangesIn(text, known);
      return places.flatMap(({ end, start }, index) =>
        ranges.some((range) => range.start < end && start < range.end)
          ? [index]
          : [],
      );
    };
    await assertProperty(
      "hides no known value",
      fc.property(
        fc.array(word, { maxLength: 8, minLength: 2 }),
        fc.array(fc.oneof(fc.constant(" "), gap), {
          maxLength: 7,
          minLength: 7,
        }),
        (words, gaps) => {
          expect(covered(words, gaps)).toEqual(
            expect.arrayContaining(covered(words, [])),
          );
        },
      ),
    );
  });
});

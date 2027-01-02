import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import type { Block } from "@stll/legal-ast/document-ast";
import { OBJECT_SIGN, TEXT_GAP_KINDS } from "@stll/legal-ast/inline";
import { placeGaps, textGapInline } from "@stll/legal-ast/text-gap";
import type { PlacedGap, TextWithGaps } from "@stll/legal-ast/text-gap";
import { corpusTokens } from "@stll/legal-morphology/corpus-tokens";
import { assertProperty } from "@stll/property-testing";

import {
  describeTextGaps,
  gapMarker,
  gapMarkersIn,
  servedText,
  servedWindowSize,
  statuteTextGapFields,
  storedExcerpt,
  windowWithGaps,
} from "@/api/lib/legal-search/statute-text-gaps";
import { LIMITS } from "@/api/lib/limits";

/** Printed words between gaps, the gaps placed at their signs. */
const textArbitrary = fc
  .array(
    fc.record({
      words: fc.string({ maxLength: 40 }),
      kind: fc.constantFrom(...TEXT_GAP_KINDS),
    }),
    { maxLength: 8 },
  )
  .chain((parts) =>
    fc.string({ maxLength: 40 }).map((last): TextWithGaps<PlacedGap> => {
      let text = "";
      const gaps: PlacedGap[] = [];
      for (const [index, { kind, words }] of parts.entries()) {
        text += words.replaceAll(OBJECT_SIGN, "");
        gaps.push({ kind, at: text.length, anchorId: `par_${String(index)}` });
        text += OBJECT_SIGN;
      }
      return { text: text + last.replaceAll(OBJECT_SIGN, ""), gaps };
    }),
  );

const LONGEST_MARKER = Math.max(
  ...TEXT_GAP_KINDS.map((kind) => gapMarker({ kind }).length),
);

describe("a statute text served to a model", () => {
  test("windows put together are the whole text, each gap marked once and in one window", async () => {
    await assertProperty(
      "windows put together are the whole text, each gap marked once and in one window",
      fc.property(
        textArbitrary,
        fc.integer({ min: 1, max: 200 }),
        (part, maxChars) => {
          const sizeAt = servedWindowSize(part, maxChars);
          const windows: ReturnType<typeof windowWithGaps<PlacedGap>>[] = [];
          let start = 0;
          while (start < part.text.length) {
            const text = part.text.slice(start, start + sizeAt(start));
            expect(text.length).toBeGreaterThan(0);
            windows.push(windowWithGaps(part, { start, text }));
            start += text.length;
          }
          expect(windows.map(({ text }) => text).join("")).toBe(
            servedText(part),
          );
          for (const { elsewhere, here, text } of windows) {
            expect(text.length).toBeLessThanOrEqual(
              Math.max(maxChars, LONGEST_MARKER),
            );
            expect(gapMarkersIn(text)).toHaveLength(here.length);
            expect(here.length + elsewhere.length).toBe(part.gaps.length);
          }
          expect(windows.flatMap(({ here }) => here)).toEqual([...part.gaps]);
        },
      ),
    );
  });

  test("words quoted from a served text are the stored words again", async () => {
    await assertProperty(
      "words quoted from a served text are the stored words again",
      fc.property(textArbitrary, (part) => {
        expect(storedExcerpt(servedText(part))).toBe(part.text);
        expect(servedText(part)).not.toContain(OBJECT_SIGN);
      }),
    );
  });

  test("any text and gaps placeGaps can return stay within window bounds for any limit >= 1", async () => {
    const placedByPlaceGapsArb = fc
      .record({
        textParts: fc.array(fc.string({ maxLength: 25 }), {
          minLength: 1,
          maxLength: 6,
        }),
        blockGapKinds: fc.array(fc.constantFrom(...TEXT_GAP_KINDS), {
          maxLength: 5,
        }),
      })
      .map(({ blockGapKinds, textParts }) => {
        const text = textParts
          .map((part) => part.replaceAll(OBJECT_SIGN, ""))
          .join(OBJECT_SIGN);
        const block: Block = {
          id: "p1",
          anchorId: "par_1",
          type: "paragraph",
          inlines: blockGapKinds.map((kind) => textGapInline({ kind })),
          plainText: OBJECT_SIGN.repeat(blockGapKinds.length),
        };
        return placeGaps(text, [block]);
      });

    await assertProperty(
      "any text and gaps placeGaps can return stay within window bounds for any limit >= 1",
      fc.property(
        placedByPlaceGapsArb,
        fc.integer({ min: 1, max: 200 }),
        (part, maxChars) => {
          const sizeAt = servedWindowSize(part, maxChars);
          const windows: ReturnType<typeof windowWithGaps<PlacedGap>>[] = [];
          let start = 0;
          do {
            const text = part.text.slice(start, start + sizeAt(start));
            if (part.text.length > 0) {
              expect(text.length).toBeGreaterThan(0);
            }
            windows.push(windowWithGaps(part, { start, text }));
            start += text.length;
          } while (start < part.text.length);

          expect(windows.map(({ text }) => text).join("")).toBe(
            servedText(part),
          );
          for (const { elsewhere, here, text } of windows) {
            expect(text.length).toBeLessThanOrEqual(
              Math.max(maxChars, LONGEST_MARKER + 1),
            );
            expect(gapMarkersIn(text)).toHaveLength(here.length);
            expect(here.length + elsewhere.length).toBe(part.gaps.length);
          }
          expect(windows.flatMap(({ here }) => here)).toEqual([...part.gaps]);
        },
      ),
    );
  });

  test("unpaired signs and trailing gaps stay within window bounds and leak no bare sign", () => {
    const block: Block = {
      id: "p1",
      anchorId: "p1",
      type: "paragraph",
      inlines: [
        textGapInline({ kind: "table" }),
        textGapInline({ kind: "picture" }),
      ],
      plainText: `${"a".repeat(30)}${OBJECT_SIGN}${"b".repeat(80)}`,
    };
    const part = placeGaps(block.plainText, [block]);
    const maxChars = 120;
    const sizeAt = servedWindowSize(part, maxChars);
    const windows: ReturnType<typeof windowWithGaps<PlacedGap>>[] = [];
    let start = 0;
    while (start < part.text.length) {
      const text = part.text.slice(start, start + sizeAt(start));
      expect(text.length).toBeGreaterThan(0);
      windows.push(windowWithGaps(part, { start, text }));
      start += text.length;
    }
    expect(windows.map(({ text }) => text).join("")).toBe(servedText(part));
    for (const { elsewhere, here, text } of windows) {
      expect(text).not.toContain(OBJECT_SIGN);
      expect(text.length).toBeLessThanOrEqual(maxChars);
      expect(gapMarkersIn(text)).toHaveLength(here.length);
      expect(here.length + elsewhere.length).toBe(part.gaps.length);
    }
    expect(windows.flatMap(({ here }) => here)).toEqual([...part.gaps]);
  });
});

describe("what is stated beside a statute text", () => {
  const gap = (index: number) => ({
    kind: "table" as const,
    anchorId: `par_${String(index)}`,
  });

  test("nothing where no gap is known: a text is never called complete", () => {
    expect(statuteTextGapFields({ here: [], elsewhere: [] })).toEqual({});
  });

  test("omits anchor when a gap has no known anchor", () => {
    const result = statuteTextGapFields({
      here: [{ kind: "other", anchorId: null }],
      elsewhere: [],
    });
    expect(result).toEqual({
      textComplete: false,
      textGaps: {
        here: 1,
        elsewhere: 0,
        places: [{ where: "here", kind: "other" }],
      },
    });
    expect(result.textGaps?.places[0]).not.toHaveProperty("anchor");
  });

  test("every gap is counted where the list of places is cut", () => {
    const max = LIMITS.legislationTextGapPlacesMax;
    const here = Array.from({ length: max }, (_unused, index) => gap(index));
    expect(statuteTextGapFields({ here, elsewhere: [gap(max)] })).toMatchObject(
      {
        textComplete: false,
        textGaps: { here: max, elsewhere: 1, placesOmitted: true },
      },
    );
    const wide = [
      { kind: "missing-in-source-part" as const, anchorId: "part" },
      { kind: "most-of-act" as const, anchorId: "act" },
    ];
    for (const sides of [
      { here, elsewhere: wide },
      { here: [...here, ...wide], elsewhere: [] },
    ]) {
      expect(
        statuteTextGapFields(sides).textGaps?.places.slice(0, 3),
      ).toMatchObject([
        { kind: "most-of-act" },
        { kind: "missing-in-source-part" },
        { kind: "table", where: "here" },
      ]);
    }
    const { textGaps } = statuteTextGapFields({ here, elsewhere: [] });
    expect(textGaps?.places).toHaveLength(max);
    expect(textGaps).not.toHaveProperty("placesOmitted");
  });
});

test.each([
  "missing-in-source",
  "missing-in-source-part",
  "most-of-act",
] as const)(
  "words the official text lacks are never promised from the official source: %s",
  (kind) => {
    const mark = gapMarker({ kind });

    expect(mark).toContain("and in the official text in this language");
    expect(mark).not.toContain("see source_url");
    expect(storedExcerpt(`Obec ${mark} vede`)).toBe("Obec \uFFFC vede");
    expect(gapMarkersIn(mark)).toEqual([mark]);
    expect(describeTextGaps({ here: 1, elsewhere: 0 })).toContain(
      "the official text lacks the words too",
    );
    expect(
      describeTextGaps({
        here: 0,
        elsewhere: 1,
        around: [{ kind: "most-of-act", anchorId: "act" }],
      }),
    ).toContain("The official text in this language lacks most of this act");
  },
);

test("an act held as its title page is not said to lack its text at the publisher", () => {
  const said = describeTextGaps({
    here: 0,
    elsewhere: 1,
    around: [{ kind: "title-page-only", anchorId: "act" }],
  });
  expect(said).not.toContain("lacks most of this act");
  expect(said).toContain("the official source has the rest");
});

test("a mark is no word of the act", () => {
  expect(corpusTokens(`Obec ${OBJECT_SIGN}vede`)).toEqual(
    corpusTokens("Obec vede"),
  );
});

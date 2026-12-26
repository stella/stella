import { describe, expect, setDefaultTimeout, test } from "bun:test";
import fc from "fast-check";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import { STORE_RESERVE_MS } from "@/api/lib/load/request-budget";
import {
  fillReserveMs,
  LARGE_DOCUMENT_WEIGHT,
  webFillTime,
} from "@/api/lib/templates/fill-request-time";
import { fillWeight } from "@/api/lib/templates/fill-weight";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import { manualRequestBudget } from "@/api/tests/helpers/request-budget";
import { testDocxFile } from "@/api/tests/helpers/scanned-file";

setDefaultTimeout(propertyTestTimeout(30_000));

const OUTPUTS = ["docx", "pdf"] as const;

/** What a page waited for a whole fill whose route declared no time. */
const UNDECLARED_PAGE_WAIT_MS = 30_000;

/** Slowest build (letterhead and scan included) and conversion, in ms. */
const MEASURED = [
  { pages: 5, weight: 24_409, build: 670, convert: 1100 },
  { pages: 69, weight: 402_723, build: 2180, convert: 3500 },
  { pages: 171, weight: 1_008_584, build: 5440, convert: 17_800 },
  { pages: 340, weight: 2_007_228, build: 8100, convert: 17_900 },
] as const;

const weightOf = async (
  paragraphs: readonly string[],
  values: Record<string, unknown> = {},
  bodies: Parameters<typeof fillWeight>[0]["bodies"] = {},
) =>
  await fillWeight({
    file: testDocxFile(
      await minimalDocx(
        paragraphs
          .map((text) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`)
          .join(""),
      ),
    ),
    values,
    bodies,
  });

const loopOf = (rows: number) => ({
  rows: Array.from({ length: rows }, () => ({ name: "A" })),
});

describe("the weight of a fill's document", () => {
  const line = "The tenant pays the rent.";
  const lineWeight = async () =>
    (await weightOf([line])) - (await weightOf([]));

  test("a paragraph counts once per row of the loops around it", async () => {
    const values = {
      rows: [{ items: [1, 2, 3] }, { items: [4] }, { items: [] }],
    };
    const nested = [
      "{% for row in rows %}",
      "{% for item in row.items %}",
      line,
      "{% endfor %}",
      line,
      "{% endfor %}",
    ];
    // Four items and three rows.
    expect(
      (await weightOf(nested, values)) - (await weightOf([], values)),
    ).toBe(7 * (await lineWeight()));
  });

  test("a linked clause counts where its slot renders it, and both sides of a condition count", async () => {
    const bodies = { "@clause:Terms": [{ text: line }, { text: line }] };
    const slot = '{{ clause("Terms") }}';
    const alone = await weightOf([slot]);
    expect((await weightOf([slot], {}, bodies)) - alone).toBe(
      2 * (await lineWeight()),
    );
    expect(
      await weightOf([
        "{% if later %}",
        line,
        "{% else %}",
        line,
        "{% endif %}",
      ]),
    ).toBeGreaterThan(2 * (await lineWeight()));
  });

  test("a document never weighs less for another paragraph or row", async () => {
    await assertProperty(
      "a document never weighs less for another paragraph or row",
      fc.asyncProperty(
        fc.array(fc.stringMatching(/^[a-z ]{0,40}$/u), { maxLength: 8 }),
        fc.nat({ max: 8 }),
        async (paragraphs, rows) => {
          const looped = [
            "{% for row in rows %}",
            ...paragraphs,
            "{% endfor %}",
          ];
          const weight = await weightOf(looped, loopOf(rows));
          expect(
            await weightOf(looped, loopOf(rows + 1)),
          ).toBeGreaterThanOrEqual(weight);
          expect(
            await weightOf([...looped, "more"], loopOf(rows)),
          ).toBeGreaterThan(weight);
        },
      ),
      { numRuns: 40 },
    );
  });
});

describe("the time a document leaves its texts", () => {
  test("what a fill reserves grows with its document, up to that of a large one", () => {
    assertProperty(
      "what a fill reserves grows with its document, up to that of a large one",
      fc.property(
        fc.constantFrom(...OUTPUTS),
        fc.nat({ max: 3 * LARGE_DOCUMENT_WEIGHT }),
        fc.nat({ max: LARGE_DOCUMENT_WEIGHT }),
        (output, weight, more) => {
          const reserve = fillReserveMs(output, weight);
          expect(fillReserveMs(output, weight + more)).toBeGreaterThanOrEqual(
            reserve,
          );
          expect(reserve).toBeLessThanOrEqual(
            { docx: 15_100, pdf: 33_000 }[output],
          );
        },
      ),
    );
  });

  test.each(OUTPUTS)(
    "a letter as %s leaves its texts more than the page once waited in all",
    async (output) => {
      const weight = await weightOf(
        Array.from({ length: 30 }, () =>
          "The tenant pays the rent. ".repeat(8),
        ),
      );
      expect(
        webFillTime(manualRequestBudget().budget, output)(weight).requestMs,
      ).toBeGreaterThan(UNDECLARED_PAGE_WAIT_MS);
    },
  );

  // The slowest of each size, on half a processor core.
  test.each(MEASURED)(
    "a document of $pages pages has the time it took",
    ({ weight, build, convert }) => {
      expect(
        fillReserveMs("docx", weight) - STORE_RESERVE_MS,
      ).toBeGreaterThanOrEqual(build);
      expect(
        fillReserveMs("pdf", weight) - fillReserveMs("docx", weight),
      ).toBeGreaterThanOrEqual(convert);
    },
  );
});

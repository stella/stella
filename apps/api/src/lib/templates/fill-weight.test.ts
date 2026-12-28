import { describe, expect, setDefaultTimeout, test } from "bun:test";
import * as fc from "fast-check";

import { MAX_BLOCK_NESTING } from "@stll/docx-engine/block-directives";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import { STORE_RESERVE_MS } from "@/api/lib/load/request-budget";
import {
  fillReserveMs,
  LARGE_DOCUMENT_WEIGHT,
  webFillTime,
} from "@/api/lib/templates/fill-request-time";
import {
  BYTES_PER_CHARACTER,
  fillWeight,
} from "@/api/lib/templates/fill-weight";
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

type Bodies = Parameters<typeof fillWeight>[0]["bodies"];

const paragraphXml = (text: string) =>
  `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;

/** What the paragraphs weigh; the file's own size, a rounding, is taken off. */
const weightOfXml = async (
  xml: string,
  values: Record<string, unknown> = {},
  bodies: Bodies = {},
) => {
  const file = testDocxFile(await minimalDocx(xml));
  const weight = await fillWeight({ file, values, bodies });
  return Math.round(weight - file.bytes.byteLength / BYTES_PER_CHARACTER);
};

const weightOf = async (
  paragraphs: readonly string[],
  values?: Record<string, unknown>,
  bodies?: Bodies,
) => await weightOfXml(paragraphs.map(paragraphXml).join(""), values, bodies);

/** A table of one row, with the given paragraphs in each cell. */
const rowXml = (cells: readonly (readonly string[])[]) =>
  `<w:tbl><w:tr>${cells
    .map((cell) => `<w:tc>${cell.map(paragraphXml).join("")}</w:tc>`)
    .join("")}</w:tr></w:tbl>`;

const loopOf = (rows: number) => ({
  rows: Array.from({ length: rows }, () => ({ name: "A" })),
});

describe("the weight of a fill's document", () => {
  const line = "The tenant pays the rent.";
  const lineWeight = async () =>
    (await weightOf([line])) - (await weightOf([]));

  /** Rows without items, counting how often the items of one are read. */
  const countingRows = (length: number) => {
    let reads = 0;
    const rows = Array.from({ length }, () => ({
      get items(): readonly string[] {
        reads += 1;
        return [];
      },
    }));
    return { values: { rows }, reads: () => reads };
  };

  test("many loops over a long list end the weighing at a large document", async () => {
    const { values, reads } = countingRows(5000);
    const loops = Array.from({ length: 2000 }, () => [
      "{% for item in row.items %}",
      "{% endfor %}",
    ]).flat();
    const weight = await weightOf(
      ["{% for row in rows %}", ...loops, "{% endfor %}"],
      values,
    );
    expect(weight).toBeGreaterThan(0.99 * LARGE_DOCUMENT_WEIGHT);
    // Every loop reading every row would be ten million reads.
    expect(reads()).toBeLessThanOrEqual(LARGE_DOCUMENT_WEIGHT + 2 * 5000);
  });

  test.each(["paragraphs of their own", "one paragraph"] as const)(
    "loops nested deeper than they render end the weighing, in %s",
    async (form) => {
      const { values, reads } = countingRows(100);
      const nested = Array.from(
        { length: 2000 },
        (_, index) => `{% for item${index} in row.items %}`,
      );
      const weight = await weightOf(
        [
          "{% for row in rows %}",
          ...(form === "one paragraph" ? [nested.join(" ")] : nested),
        ],
        values,
      );
      expect(weight).toBeGreaterThan(0.99 * LARGE_DOCUMENT_WEIGHT);
      expect(reads()).toBeLessThanOrEqual((MAX_BLOCK_NESTING + 1) * 100);
    },
  );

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

  test("a loop around a row weighs the same in its cells and in paragraphs of its own", async () => {
    await assertProperty(
      "a loop around a row weighs the same in its cells and in paragraphs of its own",
      fc.asyncProperty(
        fc.array(fc.stringMatching(/^[a-z]{1,20}$/u), {
          minLength: 2,
          maxLength: 5,
        }),
        fc.nat({ max: 8 }),
        async (cells, rows) => {
          const open = "{% for row in rows %}";
          const close = "{% endfor %}";
          const last = cells.length - 1;
          const hugging = cells.map((text, index) => [
            `${index === 0 ? open : ""}${text}${index === last ? close : ""}`,
          ]);
          const apart = cells.map((text, index) => [
            ...(index === 0 ? [open] : []),
            text,
            ...(index === last ? [close] : []),
          ]);
          const values = loopOf(rows);
          const weight = await weightOfXml(rowXml(hugging), values);
          expect(weight).toBe(await weightOfXml(rowXml(apart), values));
          expect(
            (await weightOfXml(rowXml(hugging), loopOf(rows + 1))) - weight,
          ).toBeGreaterThanOrEqual(100 * cells.length);
        },
      ),
      { numRuns: 40 },
    );
  });

  test("a loop inside a paragraph or a linked clause counts once per row", async () => {
    const inline = `Parties: {% for row in rows %}${line}{% endfor %}`;
    const grown = async (
      paragraphs: readonly string[],
      bodies?: Bodies,
    ): Promise<number> => {
      const values = [loopOf(3), loopOf(7)] as const;
      const [three, seven] = await Promise.all(
        values.map(
          async (rows) =>
            (await weightOf(paragraphs, rows, bodies)) -
            (await weightOf([], rows)),
        ),
      );
      return (seven ?? 0) - (three ?? 0);
    };
    expect(await grown([inline])).toBe(4 * line.length);
    const slot = '{{ clause("Terms") }}';
    expect(
      await grown([slot], {
        "@clause:Terms": [
          { text: "{% for row in rows %}", isDirective: true },
          { text: line },
          { text: "{% endfor %}", isDirective: true },
          { text: inline },
        ],
      }),
    ).toBe(4 * ((await lineWeight()) + line.length));
    // A clause in a loop reads that loop's rows.
    const nested = { rows: [{ items: [1, 2] }, { items: [3] }] };
    const bodies = {
      "@clause:Terms": [
        { text: `{% for item in row.items %}${line}{% endfor %}` },
      ],
    };
    const looped = ["{% for row in rows %}", slot, "{% endfor %}"];
    expect(
      (await weightOf(looped, nested, bodies)) -
        (await weightOf(looped, nested)),
    ).toBe(2 * 100 + 3 * line.length);
  });

  test("a template's photos have the time they took", async () => {
    // Twice a build of 35 MB on a whole core, and its conversion on half one.
    const weight = (35 * 1024 * 1024) / BYTES_PER_CHARACTER;
    expect(
      fillReserveMs("docx", weight) - fillReserveMs("docx", 0) + 1000,
    ).toBeGreaterThanOrEqual(3800);
    const file = testDocxFile(await minimalDocx(paragraphXml(line)));
    expect(await fillWeight({ file, values: {}, bodies: {} })).toBeGreaterThan(
      await weightOf([line]),
    );
    expect(
      fillReserveMs("pdf", weight) - fillReserveMs("docx", weight),
    ).toBeGreaterThanOrEqual(6100);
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
  test("what a fill reserves grows with its document, up to that of a large one", async () => {
    await assertProperty(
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

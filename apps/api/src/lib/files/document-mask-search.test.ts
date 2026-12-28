import { Result } from "better-result";
import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { inspect } from "node:util";

import { assertProperty, propertySeed } from "@stll/property-testing";

import { SubprocessError } from "@/api/lib/errors/tagged-errors";

import { documentMaskMatches } from "./document-mask-matches";
import {
  readDocumentMaskAnswer,
  searchDocumentMask,
} from "./document-mask-search";

const { signal } = new AbortController();

const LISTED = [
  {
    canonical: "Severní molo",
    label: "miscellaneous",
    variants: ["SM 😀", '"Molo" \\ sever'],
  },
  { canonical: "Jan Hlaváč", label: "person", variants: [] },
  { canonical: "Hafenkontor GmbH", label: "client", variants: ["Nordkai"] },
];

const PIECES = [
  "Severního mola",
  "Janem\nHlaváčem",
  "HAFENKONTORS GMBH",
  "SM 😀",
  '"Molo" \\ sever',
  // Half of a surrogate pair, as a PDF's text can hold.
  "\ud83d",
  "\u0000",
  "an unrelated line",
];

/** Many listed terms on a long text. */
const LONG_SEARCH = {
  signal,
  text: "The parties met at the harbour and signed the lease. ".repeat(4000),
  terms: Array.from({ length: 200 }, (_, index) => ({
    canonical: `Hafenkontor ${index} Nordkai`,
    label: "organization",
    variants: [],
  })),
};

test("the worker answers what the search in place answers", async () => {
  await assertProperty(
    "the worker answers what the search in place answers",
    fc.asyncProperty(
      fc.shuffledSubarray(LISTED, { minLength: 1 }),
      fc.array(fc.constantFrom(...PIECES), { minLength: 1, maxLength: 12 }),
      async (terms, pieces) => {
        const text = pieces.join(" ");
        expect(await searchDocumentMask({ text, terms, signal })).toEqual({
          status: "searched",
          matches: await documentMaskMatches(text, terms),
        });
      },
    ),
    { numRuns: 6, seed: propertySeed() },
  );
});

test("the caller's event loop turns while a long list is searched", async () => {
  let turns = 0;
  let searching = true;
  const turn = () => {
    turns += 1;
    if (searching) {
      setImmediate(turn);
    }
  };
  setImmediate(turn);
  const search = await searchDocumentMask(LONG_SEARCH);
  searching = false;
  expect(search.status).toBe("searched");
  // A search in this process leaves the loop a handful of turns.
  expect(turns).toBeGreaterThan(1000);
});

test.each([
  ["time", { timeoutMs: 1 }], // timeout under test
  ["memory", { maxRssBytes: 1 }],
])(
  "a search over its %s limit is stopped and says so",
  async (_limit, options) => {
    expect(await searchDocumentMask({ ...LONG_SEARCH, ...options })).toEqual({
      status: "over-limit",
    });
  },
);

const answerOf = (text: string) => Result.ok(new TextEncoder().encode(text));

test.each([
  ["cut short", answerOf('[{"surface":Hafenkontor'), "invalid_output"],
  [
    "of another shape",
    answerOf('[{"surface":["Hafenkontor"],"label":"Hafenkontor"}]'),
    "invalid_output",
  ],
  [
    "of a worker that failed",
    Result.err(
      new SubprocessError({
        message: "Worker failed (exit 1): Hafenkontor",
        exitCode: 1,
        termination: null,
        cause: "Hafenkontor",
      }),
    ),
    "exit_1",
  ],
])(
  "an answer %s fails by its kind and exit state alone",
  (_kind, answered, code) => {
    const search = readDocumentMaskAnswer(answered);
    expect(search).toMatchObject({ status: "failed", cause: { code } });
    expect(
      inspect(search, { depth: Infinity, showHidden: true }),
    ).not.toContain("Hafenkontor");
  },
);

test("a cancelled search is stopped and is not over any limit", async () => {
  const controller = new AbortController();
  const searching = searchDocumentMask({
    ...LONG_SEARCH,
    signal: controller.signal,
  });
  controller.abort();
  expect(await searching).toMatchObject({ status: "failed" });
});

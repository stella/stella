/** Every book and act here is invented. */
import { expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  LIBRARY_EDITION_LABEL_MAX_LENGTH,
  LIBRARY_LANGUAGE_MAX_LENGTH,
  LIBRARY_PUBLISHER_MAX_LENGTH,
  LIBRARY_WORK_AUTHOR_MAX_LENGTH,
  LIBRARY_WORK_AUTHORS_MAX_COUNT,
  LIBRARY_WORK_TITLE_MAX_LENGTH,
} from "@stll/api-contract/library";
import type { LibraryFrontMatterField } from "@stll/api-contract/library-markdown";
import { assertProperty } from "@stll/property-testing";

import { type BookDescription, openFrontMatter } from "./book-front-matter";

/** A value as it stands in the file, and what must come of it. */
type Stated = {
  value: unknown;
  outcome:
    | { type: "used"; description: Partial<BookDescription> }
    | { type: "reported"; description: Partial<BookDescription> };
};

const used = (
  value: unknown,
  description: Partial<BookDescription>,
): Stated => ({ value, outcome: { type: "used", description } });
const reported = (
  value: unknown,
  description: Partial<BookDescription>,
): Stated => ({ value, outcome: { type: "reported", description } });

const words = (maxLength: number) =>
  fc
    .array(fc.constantFrom("Kniha", "o", "lodích", "2.", "vydání"), {
      minLength: 1,
      maxLength: 400,
    })
    .map((parts) => parts.join(" ").slice(0, maxLength).trim());
const tooLong = (maxLength: number) =>
  fc.integer({ min: 1, max: 50 }).map((over) => "a".repeat(maxLength + over));
const empty = fc.constantFrom<unknown>(null, "", "  ", {}, []);

const textField = (
  key: "editionLabel" | "language" | "publisher" | "title",
  maxLength: number,
) =>
  fc.oneof(
    words(maxLength).map((value) => used(value, { [key]: value })),
    fc
      .oneof(tooLong(maxLength), empty)
      .map((value) => reported(value, { [key]: null })),
  );

const ACT = "https://www.e-sbirka.cz/eli/cz/sb/2090/12";

/** Total over the fields, so that a new one is generated too. */
const FIELDS: Record<
  Exclude<LibraryFrontMatterField, "references">,
  fc.Arbitrary<Stated>
> = {
  title: textField("title", LIBRARY_WORK_TITLE_MAX_LENGTH),
  edition: textField("editionLabel", LIBRARY_EDITION_LABEL_MAX_LENGTH),
  publisher: textField("publisher", LIBRARY_PUBLISHER_MAX_LENGTH),
  language: textField("language", LIBRARY_LANGUAGE_MAX_LENGTH),
  author: fc.oneof(
    fc
      .array(words(LIBRARY_WORK_AUTHOR_MAX_LENGTH), {
        maxLength: LIBRARY_WORK_AUTHORS_MAX_COUNT,
      })
      .map((authors) => used(authors, { authors })),
    fc.constantFrom(
      used(["Jana \u202EVymyšlená\u202C"], { authors: ["Jana Vymyšlená"] }),
      reported(["\u202E\u202C"], { authors: [] }),
      reported(null, { authors: [] }),
      reported(["Jana Vymyšlená", null], { authors: [] }),
      reported(
        ["Jana Vymyšlená", "a".repeat(LIBRARY_WORK_AUTHOR_MAX_LENGTH + 1)],
        {
          authors: [],
        },
      ),
      reported(
        Array.from({ length: LIBRARY_WORK_AUTHORS_MAX_COUNT + 1 }, () => "Jan"),
        { authors: [] },
      ),
      reported({ given: ["Jana"], family: "Vymyšlená" }, { authors: [] }),
      used(
        { given: "Jana", family: "Vymyšlená" },
        {
          authors: ["Jana Vymyšlená"],
        },
      ),
    ),
  ),
  issued: fc.constantFrom(
    used(2090, { publicationYear: 2090 }),
    used("2090-07", { publicationYear: 2090 }),
    used("2090-07-31", { publicationYear: 2090 }),
    reported("2090-13", { publicationYear: null }),
    reported(1399, { publicationYear: null }),
    reported("léto", { publicationYear: null }),
    reported(null, { publicationYear: null }),
  ),
  ISBN: fc.constantFrom(
    used("978-0-306-40615-7", { isbn: "9780306406157" }),
    used("ISBN 0-306-40615-2", { isbn: "0306406152" }),
    reported("978-0-306-40615-8", { isbn: null }),
    reported("978-0-306-40615-7, 0-306-40615-2", { isbn: null }),
    reported("neuvedeno", { isbn: null }),
    reported(null, { isbn: null }),
  ),
  "law-as-of": fc.constantFrom(
    used("2091-01-01", { lawAsOf: { type: "day", day: "2091-01-01" } }),
    reported("2091-02-30", { lawAsOf: { type: "unreadable" } }),
    reported("", { lawAsOf: { type: "unreadable" } }),
    reported(null, { lawAsOf: { type: "unreadable" } }),
  ),
  "comments-on": fc.constantFrom(
    used(ACT, {
      commentsOn: {
        type: "act",
        eli: "eli/cz/sb/2090/12",
        jurisdiction: "CZE",
      },
    }),
    reported("sbírka", { commentsOn: { type: "unreadable" } }),
    reported("", { commentsOn: { type: "unreadable" } }),
    reported(null, { commentsOn: { type: "unreadable" } }),
  ),
};

const NOTHING_STATED = {
  title: null,
  authors: [],
  editionLabel: null,
  publicationYear: null,
  publisher: null,
  isbn: null,
  language: null,
  lawAsOf: { type: "not_stated" },
  commentsOn: { type: "not_stated" },
} satisfies Omit<BookDescription, "problems">;

const fileWith = (lines: readonly string[]) =>
  `---\n${lines.join("\n")}\n---\n\nText.\n`;

test("library.front-matter.used-or-reported", async () => {
  await assertProperty(
    "library.front-matter.used-or-reported",
    fc.property(
      fc
        .record(FIELDS, { requiredKeys: [] })
        .filter((fields) => Object.keys(fields).length > 0),
      (fields) => {
        const stated = Object.entries(fields);
        const { description, body } = openFrontMatter(
          fileWith(
            stated.map(
              ([field, { value }]) => `${field}: ${JSON.stringify(value)}`,
            ),
          ),
          new Set(),
        );
        const { problems, ...rest } = description;
        const expected = { ...NOTHING_STATED };
        for (const [, { outcome }] of stated) {
          Object.assign(expected, outcome.description);
        }
        expect(rest).toEqual(expected);
        expect(
          problems
            .map(({ field, line }) => `${field}:${String(line)}`)
            .toSorted(),
        ).toEqual(
          stated
            .flatMap(([field, { outcome }], index) =>
              outcome.type === "reported"
                ? [`${field}:${String(index + 2)}`]
                : [],
            )
            .toSorted(),
        );
        expect(body.trim()).toBe("Text.");
      },
    ),
  );
});

const listedSource = fc.record(
  {
    id: fc.oneof(
      fc.constantFrom("lode", "plavba", "pristav"),
      fc.constantFrom<unknown>(null, "", {}, "a".repeat(2000)),
    ),
    type: fc.constantFrom("legislation", "book"),
    title: fc.oneof(
      fc.constantFrom("zákon o lodích", "zákon o plavbě"),
      fc.constantFrom<unknown>(null, "a".repeat(2000)),
    ),
    URL: fc.oneof(
      fc.constantFrom(ACT, `${ACT}/2090-01-01`),
      fc.constantFrom<unknown>(null, `${ACT}#${"a".repeat(3000)}`),
    ),
  },
  { requiredKeys: ["type"] },
);

/** Text that is absent or short enough; the generated ones are far from it. */
const isUsableText = (value: unknown): boolean =>
  value === undefined ||
  (typeof value === "string" && value !== "" && value.length < 1000);

test("library.front-matter.references-used-or-reported", async () => {
  await assertProperty(
    "library.front-matter.references-used-or-reported",
    fc.property(
      fc.array(fc.oneof(listedSource, fc.constantFrom("text", null)), {
        maxLength: 12,
      }),
      fc.boolean(),
      (sources, onOneLine) => {
        const lines = onOneLine
          ? [`references: ${JSON.stringify(sources)}`]
          : [
              "references:",
              ...sources.flatMap((source) => [
                `  - ${JSON.stringify(source)}`,
                "",
              ]),
            ];
        const { description, references } = openFrontMatter(
          fileWith(["title: Kniha", ...lines]),
          new Set(),
        );
        const reportedLines = new Set(
          description.problems.map(({ field, line }) => {
            expect(field).toBe("references");
            return line;
          }),
        );
        const seen = new Set<unknown>();
        for (const [index, source] of sources.entries()) {
          if (
            typeof source === "object" &&
            source !== null &&
            typeof source.id === "string" &&
            [source.id, source.title, source.URL].every(isUsableText) &&
            !seen.has(source.id)
          ) {
            seen.add(source.id);
            const kept: unknown = references.get(source.id);
            expect(kept).toEqual({
              title: source.title ?? source.id,
              address: source.URL ?? null,
              kind: source.type === "legislation" ? "law" : "other",
            });
          } else {
            expect(reportedLines.has(onOneLine ? 3 : 4 + index * 2)).toBe(true);
          }
        }
        expect(references.size).toBe(seen.size);
      },
    ),
  );
});

test("a field given twice is reported, for neither value can be preferred", () => {
  const { description } = openFrontMatter(
    fileWith([
      `comments-on: ${ACT}`,
      "comments-on: https://www.e-sbirka.cz/eli/cz/sb/2090/34",
    ]),
    new Set(),
  );
  // Where the YAML itself forbids it, the whole block is reported.
  expect(description.commentsOn).toEqual({ type: "unreadable" });
  expect(description.problems.length).toBe(1);
});

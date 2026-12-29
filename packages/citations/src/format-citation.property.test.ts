import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { DECISION_PRIMARY_REFERENCE_TYPES } from "@stll/legal-ast/decision-identifier";
import { assertProperty } from "@stll/property-testing";
import { Temporal } from "@stll/time";

import type { Detail, Details } from "./citation-details";
import type {
  ArticleSource,
  BookDetails,
  CitableStatute,
  CitationForm,
  Cited,
  DecisionSource,
} from "./citation-source";
import { CITATION_STYLE_IDS } from "./citation-style";
import { citationText, closedCitation } from "./citation-text";
import type { CitationText } from "./citation-text";
import { citedDraft } from "./cited-draft";
import { formatCitation } from "./format-citation";

const orNull = <T>(arbitrary: fc.Arbitrary<T>) =>
  fc.option(arbitrary, { nil: null });

/** Titles and names as title pages print them, closing marks included. */
const wordArb = fc.constantFrom(
  "Smlouva",
  "Právo & stát",
  "Kdo ručí?",
  "Essays",
  "Contracts 2020",
  "<Law>",
  "O'Hara",
  "Co. Inc.",
  "§ 2913",
  "Komentář",
);
const textArb = fc
  .array(wordArb, { minLength: 1, maxLength: 3 })
  .map((words) => words.join(" "));
const numberArb = fc.integer({ min: 1, max: 1999 }).map(String);
const rangeArb = fc.oneof(
  numberArb.map((first) => ({ first, last: first })),
  fc
    .tuple(fc.integer({ min: 1, max: 1999 }), fc.integer({ min: 1, max: 300 }))
    .map(([first, length]) => ({
      first: String(first),
      last: String(first + length),
    })),
);
const dateArb = fc
  .record({
    year: fc.integer({ min: 1850, max: 2099 }),
    month: fc.integer({ min: 1, max: 12 }),
    day: fc.integer({ min: 1, max: 28 }),
  })
  .map((day) => Temporal.PlainDate.from(day));

const nameArb = fc.oneof(
  fc.record({
    type: fc.constant("person"),
    given: fc.constantFrom("Jan", "Jane Q.", "J. R.", "Jean-Paul", "Š."),
    family: fc.constantFrom("Vzor", "O'Hara", "van der Vzor", "Sample Jr."),
  }),
  fc.record({ type: fc.constant("organization"), name: textArb }),
  fc.record({ type: fc.constant("display-name"), name: textArb }),
);
const namesArb = fc.array(nameArb, { maxLength: 5 });

const bookArb: fc.Arbitrary<BookDetails> = fc.record({
  title: textArb,
  shortTitle: orNull(textArb),
  editors: namesArb,
  edition: orNull(
    fc.oneof(
      fc.record({
        type: fc.constant("number"),
        number: fc.integer({ min: 1, max: 130 }),
      }),
      fc.record({
        type: fc.constant("label"),
        label: fc.constantFrom("2. vyd.", "3rd edition, revised"),
      }),
    ),
  ),
  volume: orNull(numberArb),
  publisher: orNull(fc.constantFrom("Sample Press", "Vzor a.s.", "Co. Ltd.")),
  place: orNull(fc.constantFrom("Praha", "London")),
  year: orNull(fc.integer({ min: 1850, max: 2099 })),
  language: orNull(fc.constantFrom("cs", "en-GB", "de", "pl")),
});

const literatureArb = fc.oneof(
  fc.record({ book: bookArb, authors: namesArb }).map(
    ({ book, authors }) =>
      ({
        ...book,
        authors,
        type: "book",
      }) as const,
  ),
  fc.record({
    type: fc.constant("chapter"),
    authors: namesArb,
    title: textArb,
    pages: orNull(rangeArb),
    book: bookArb,
  }),
  fc.record({
    type: fc.constant("commentary"),
    authors: namesArb,
    provision: fc.constantFrom("§ 2913", "čl. 5"),
    book: bookArb,
  }),
  fc.record({
    type: fc.constant("article"),
    authors: namesArb,
    title: textArb,
    shortTitle: orNull(textArb),
    journal: fc.constantFrom("Právník", "Rev. Invented L."),
    journalAbbreviation: orNull(fc.constant("Inv. L.J.")),
    volume: orNull(numberArb),
    issue: orNull(numberArb),
    year: orNull(fc.integer({ min: 1850, max: 2099 })),
    pages: orNull(rangeArb),
    language: orNull(fc.constantFrom("cs", "en", "de")),
  }),
);

const decisionArb = fc.record({
  caseNumber: fc.constantFrom(
    "33 Cdo 4272/2009",
    "427 U.S. 445",
    "572 N.Y.S.2d 672",
    "No. 22-451",
    "2021-Ohio-726",
    "[2021] UKSC 17",
    "C-403/03 and C-1/04",
    "31443/96",
  ),
  caseNumberType: fc.constantFrom(...DECISION_PRIMARY_REFERENCE_TYPES),
  country: fc.constantFrom("CZE", "SVK", "GBR", "USA", "EU", "COE", "DEU"),
  court: fc.constantFrom(
    "Nejvyšší soud",
    "Supreme Court of the United States",
    "Appellate Division of the Supreme Court of the State of New York",
    "Court of Justice",
    "Court of Appeal",
    "Supreme Court of Ohio",
    "Unlisted Court",
  ),
  decisionDate: orNull(dateArb),
  decisionType: orNull(fc.constantFrom("judgment", "opinion", "usnesení")),
  ecli: orNull(fc.constant("ECLI:EU:C:2005:446")),
  formation: orNull(fc.constantFrom("chamber", "committee", "grand-chamber")),
  name: orNull(
    fc.constantFrom("A Inc. v. B Co.", "United States v. C", "D v E & F"),
  ),
  shortName: orNull(fc.constant("Short")),
});

const statuteArb = fc.record({
  country: fc.constantFrom("CZE", "GBR", "USA", "EU", "DEU"),
  eli: fc.constantFrom("", "/eli/cz/sb/2012/89"),
  kind: orNull(
    fc.constantFrom(
      "act",
      "constitutional-act",
      "decree",
      "government-regulation",
    ),
  ),
  number: orNull(
    fc.constantFrom(
      "89/2012 Sb.",
      "17 U.S.C.",
      "5 U.S.C.A.",
      "36 C.F.R.",
      "U.S. Const.",
      "Cal. Penal Code",
    ),
  ),
  gazette: orNull(
    fc.record({
      series: fc.constantFrom("C", "L"),
      publishedOn: dateArb,
      place: fc.constantFrom(
        { type: "page", issue: "119", page: "1" } as const,
        { type: "act", number: "2024/1083" } as const,
      ),
    }),
  ),
  title: textArb,
  asOf: orNull(dateArb),
});

const decisionPinpointArb = fc.record({
  type: fc.constantFrom("page", "paragraph", "pdf-page"),
  range: rangeArb,
});
const literaturePinpointArb = fc.record({
  type: fc.constantFrom("page", "paragraph", "pdf-page", "marginal-number"),
  range: rangeArb,
});
const provisionArb = fc.record({
  type: fc.constant("provision"),
  label: fc.constantFrom("§ 2913 odst. 1", "§ 107", "s 15(1)(b)", "Article 5"),
});

const citedArb: fc.Arbitrary<Cited> = fc.oneof(
  fc.record({
    type: fc.constant("decision"),
    source: decisionArb,
    pinpoint: orNull(decisionPinpointArb),
  }),
  fc.record({
    type: fc.constant("literature"),
    source: literatureArb,
    pinpoint: orNull(literaturePinpointArb),
  }),
  fc.record({
    type: fc.constant("statute"),
    source: statuteArb,
    pinpoint: orNull(provisionArb),
  }),
);

const formArb: fc.Arbitrary<CitationForm> = fc.oneof(
  fc.constant({ type: "bibliography" } as const),
  fc.record({
    type: fc.constant("footnote"),
    note: fc.oneof(
      fc.constant({ type: "first" } as const),
      fc.record({
        type: fc.constant("later"),
        firstNote: fc.integer({ min: 1, max: 400 }),
      }),
      fc.record({
        type: fc.constant("next"),
        firstNote: fc.integer({ min: 1, max: 400 }),
        previousPinpoint: orNull(
          fc.oneof(decisionPinpointArb, literaturePinpointArb, provisionArb),
        ),
      }),
    ),
  }),
);

const requestArb = fc
  .record({
    cited: citedArb,
    form: formArb,
    style: fc.constantFrom(...CITATION_STYLE_IDS),
  })
  .map(({ cited, form, style }) => ({ ...cited, form, style }));

const ENTITIES = new Map([
  ["&lt;", "<"],
  ["&gt;", ">"],
  ["&quot;", '"'],
  ["&#39;", "'"],
  ["&amp;", "&"],
]);

/** What a reader sees of the HTML. */
const textOfHtml = (html: string): string =>
  html
    .replaceAll(/<\/?i>/gu, "")
    .replaceAll(
      /&(?:lt|gt|quot|amp|#39);/gu,
      (entity) => ENTITIES.get(entity) ?? entity,
    );

const citationOf = (
  result: ReturnType<typeof formatCitation>,
): CitationText | null => (result.type === "no-form" ? null : result.citation);

/** The details of a source its formatters read through `Gaps`, all of them. */
type DetailField<Source> = {
  [Field in keyof Source]-?: Details<Source>[Field] extends Detail<infer _>
    ? Field
    : never;
}[keyof Source];

const ARTICLE_DETAILS = {
  authors: [],
  issue: null,
  journalAbbreviation: null,
  language: null,
  pages: null,
  shortTitle: null,
  volume: null,
  year: null,
} as const satisfies Record<DetailField<ArticleSource>, [] | null>;
const BOOK_DETAILS = {
  edition: null,
  editors: [],
  language: null,
  place: null,
  publisher: null,
  shortTitle: null,
  volume: null,
  year: null,
} as const satisfies Record<DetailField<BookDetails>, [] | null>;
const DECISION_DETAILS = {
  decisionDate: null,
  decisionType: null,
  ecli: null,
  formation: null,
  name: null,
  shortName: null,
} as const satisfies Record<DetailField<DecisionSource>, null>;
const STATUTE_DETAILS = {
  asOf: null,
  gazette: null,
  kind: null,
  number: null,
} as const satisfies Record<DetailField<CitableStatute>, null>;

type Removal = { field: string; cited: Cited };

/** The same citation with one detail of its source taken away, for each. */
const removals = (cited: Cited): Removal[] => {
  switch (cited.type) {
    case "decision":
      return Object.entries(DECISION_DETAILS).map(([field, none]) => ({
        field,
        cited: { ...cited, source: { ...cited.source, [field]: none } },
      }));
    case "statute":
      return Object.entries(STATUTE_DETAILS).map(([field, none]) => ({
        field,
        cited: { ...cited, source: { ...cited.source, [field]: none } },
      }));
    case "literature": {
      const { source } = cited;
      if (source.type === "article") {
        return Object.entries(ARTICLE_DETAILS).map(([field, none]) => ({
          field,
          cited: { ...cited, source: { ...source, [field]: none } },
        }));
      }
      const unsigned = {
        field: "authors",
        cited: { ...cited, source: { ...source, authors: [] } },
      };
      if (source.type === "book") {
        return [
          unsigned,
          ...Object.entries(BOOK_DETAILS).map(([field, none]) => ({
            field,
            cited: { ...cited, source: { ...source, [field]: none } },
          })),
        ];
      }
      const ofBook = Object.entries(BOOK_DETAILS).map(([field, none]) => ({
        field,
        cited: {
          ...cited,
          source: { ...source, book: { ...source.book, [field]: none } },
        },
      }));
      return source.type === "chapter"
        ? [
            unsigned,
            {
              field: "pages",
              cited: { ...cited, source: { ...source, pages: null } },
            },
            ...ofBook,
          ]
        : [unsigned, ...ofBook];
    }
    default:
      cited satisfies never;
      return [];
  }
};

const DOUBLED_RE =
  /\.\.|,,|;;|::|[?!…]\.|,\s*,|,\s*\.|\(\s*\)|\s{2}|\s[,.;)]|\(\s/u;
/** A separator with no detail on one of its sides. */
const LOOSE_SEPARATOR_RE = /^[\s,;:]|[\s,;:]$/u;

describe("every source, style and form", () => {
  test("gives a citation or a named gap", async () => {
    await assertProperty(
      "gives a citation or a named gap",
      fc.property(requestArb, (request) => {
        const result = formatCitation(request);
        switch (result.type) {
          case "complete":
            expect(result.citation.plain.trim()).not.toBe("");
            break;
          case "incomplete":
            expect(result.citation.plain.trim()).not.toBe("");
            expect(result.missing.length).toBeGreaterThan(0);
            break;
          case "no-form":
            expect(request.form.type).toBe("bibliography");
            break;
          default:
            result satisfies never;
        }
      }),
      { numRuns: 1500 },
    );
  });

  test("a detail taken away leaves a gap or a form its rule allows", async () => {
    await assertProperty(
      "a detail taken away leaves a gap or a form its rule allows",
      fc.property(
        citedArb,
        formArb,
        fc.constantFrom(...CITATION_STYLE_IDS),
        (cited, form, style) => {
          const full = citedDraft({ ...cited, form, style });
          fc.pre(full.type === "draft");
          const { plain } = citationText(full.draft.parts);
          for (const removal of removals(cited)) {
            const rest = citedDraft({ ...removal.cited, form, style });
            if (
              rest.type === "no-form" ||
              citationText(rest.draft.parts).plain === plain
            ) {
              continue;
            }
            const allowed = rest.draft.omitted.some(
              ({ field, rule }) => field === removal.field && rule !== "",
            );
            expect({
              field: removal.field,
              accounted: allowed || rest.draft.missing.length > 0,
            }).toEqual({ field: removal.field, accounted: true });
          }
        },
      ),
      { numRuns: 4000 },
    );
  });

  test("says the same in plain text and in HTML", async () => {
    await assertProperty(
      "says the same in plain text and in HTML",
      fc.property(requestArb, (request) => {
        const citation = citationOf(formatCitation(request));
        fc.pre(citation !== null);
        expect(textOfHtml(citation.html)).toBe(citation.plain);
      }),
      { numRuns: 1500 },
    );
  });

  test("doubles no punctuation, closed or open", async () => {
    await assertProperty(
      "doubles no punctuation, closed or open",
      fc.property(requestArb, (request) => {
        const citation = citationOf(formatCitation(request));
        fc.pre(citation !== null);
        expect(citation.plain).not.toMatch(DOUBLED_RE);
        expect(citation.plain).not.toMatch(LOOSE_SEPARATOR_RE);
        expect(closedCitation(citation).plain).not.toMatch(DOUBLED_RE);
      }),
      { numRuns: 1500 },
    );
  });

  test("never names a page of a PDF file as a printed page", async () => {
    await assertProperty(
      "never names a page of a PDF file as a printed page",
      fc.property(requestArb, (request) => {
        fc.pre(request.pinpoint?.type === "pdf-page");
        const { form, pinpoint } = request;
        fc.pre(
          form.type === "footnote" &&
            (form.note.type !== "next" ||
              form.note.previousPinpoint?.type !== "pdf-page"),
        );
        const citation = citationOf(formatCitation(request));
        expect(citation?.plain).toContain(pinpoint.range.first);
        expect(citation?.plain).toContain("PDF");
      }),
      { numRuns: 1500 },
    );
  });
});

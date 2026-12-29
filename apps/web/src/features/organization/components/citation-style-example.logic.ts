import type { BookSource } from "@stll/citations/citation-source";
import { NATIONAL_CITATION_STYLE } from "@stll/citations/citation-style";
import type { CitationStyleName } from "@stll/citations/citation-style";
import { formatCitation } from "@stll/citations/format-citation";
import { citePrimarySource } from "@stll/citations/primary-citation";
import type { PrimarySource } from "@stll/citations/primary-citation";
import { punctuateCitation } from "@stll/citations/quoted-copy";
import type { SelectionCitation } from "@stll/citations/quoted-copy";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import { Temporal } from "@stll/time";

/** An invented book, the same in every language: only the style changes. */
const EXAMPLE = {
  type: "book",
  authors: [{ type: "person", family: "Vzorová", given: "Jana" }],
  editors: [],
  title: "Fiktivní smlouva",
  shortTitle: null,
  edition: { type: "number", number: 2 },
  volume: null,
  publisher: "Nakladatelství Příklad",
  place: "Praha",
  year: 2024,
  language: "cs",
} as const satisfies BookSource;

const NATIONAL_EXAMPLE = {
  type: "decision",
  caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
  decisionDate: Temporal.PlainDate.from("2024-03-21"),
  decisionType: null,
  ecli: null,
  name: null,
  paragraph: null,
  pincite: null,
} as const satisfies Partial<PrimarySource>;

type NationalExample = { language: string; source: PrimarySource };

/**
 * An invented decision of the country, in its own language, for each country
 * whose national form is known and which has no released style. Any other
 * country has no example: another country's form would be a wrong one.
 */
const NATIONAL_EXAMPLES: ReadonlyMap<string, NationalExample> = new Map([
  [
    "AT",
    {
      language: "de",
      source: {
        ...NATIONAL_EXAMPLE,
        caseNumber: "99 Xx 112/24x",
        country: "AUT",
        court: "Mustergericht",
      },
    },
  ],
  [
    "BR",
    {
      language: "pt",
      source: {
        ...NATIONAL_EXAMPLE,
        caseNumber: "Apelação 9999112",
        country: "BRA",
        court: "Tribunal Exemplo",
      },
    },
  ],
  [
    "HU",
    {
      language: "hu",
      source: {
        ...NATIONAL_EXAMPLE,
        caseNumber: "99.Xx.112/2024",
        country: "HUN",
        court: "Mintabíróság",
      },
    },
  ],
  [
    "PL",
    {
      language: "pl",
      source: {
        ...NATIONAL_EXAMPLE,
        caseNumber: "XX Xx 112/24",
        country: "POL",
        court: "Sąd Przykładowy",
        decisionType: "wyrok",
      },
    },
  ],
  [
    "US",
    {
      language: "en",
      source: {
        ...NATIONAL_EXAMPLE,
        caseNumber: "999 U.S. 112",
        caseNumberType: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
        country: "USA",
        court: "Supreme Court of the United States",
        name: "Doe v. Example Corp.",
      },
    },
  ],
]);

type ExampleArgs = {
  /** The organization's primary country, for the national form. */
  country: string | null;
  style: CitationStyleName;
};

export type CitationStyleExample = {
  citation: SelectionCitation;
  language: string;
};

/** What stands as the example of a style; null where the country's own form is
 *  not known. */
export const citationStyleExample = ({
  country,
  style,
}: ExampleArgs): CitationStyleExample | null => {
  if (style === NATIONAL_CITATION_STYLE) {
    const example = NATIONAL_EXAMPLES.get(country ?? "");
    const cited =
      example === undefined ? null : citePrimarySource(example.source, style);
    return example === undefined || cited === null
      ? null
      : { citation: punctuateCitation(cited), language: example.language };
  }
  if (style === "cz") {
    const act = formatCitation({
      type: "statute",
      source: {
        country: "CZE",
        title: "občanský zákoník",
        number: "89/2012 Sb.",
        kind: "act",
        eli: "",
        gazette: null,
        asOf: null,
      },
      pinpoint: { type: "provision", label: "§ 2913 odst. 1" },
      form: { type: "footnote", note: { type: "first" } },
      style,
    });
    return act.type === "no-form"
      ? null
      : { citation: punctuateCitation(act.citation.runs), language: "cs" };
  }
  const result = formatCitation({
    type: "literature",
    source: EXAMPLE,
    pinpoint: { type: "page", range: { first: "112", last: "112" } },
    form: { type: "footnote", note: { type: "first" } },
    style,
  });
  return result.type === "no-form"
    ? null
    : {
        citation: punctuateCitation(result.citation.runs),
        language: EXAMPLE.language,
      };
};
